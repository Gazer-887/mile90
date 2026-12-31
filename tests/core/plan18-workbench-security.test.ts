import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test, vi } from 'vitest';
import type { Session } from '../../src/shared/contracts.js';
import type { BrowserPort } from '../../src/core/browser-port.js';
import { ExecutionGate } from '../../src/core/security/execution-gate.js';
import {
  runBrowserTool,
  sanitizeBrowserDiagnosticsForModel,
  sanitizeBrowserTextForModel,
  sanitizeBrowserUrlForModel,
} from '../../src/core/tools/browser-tools.js';
import { resolveBashExecutable, runCommandTool } from '../../src/core/tools/file-tools.js';
import { previewSqliteDatabase } from '../../src/core/tools/sqlite-preview.js';
import { extractArchive } from '../../src/core/tools/workbench-archive.js';
import { encodeZip, extractZipToDir } from '../../src/core/zip-codec.js';
import { isLocalPreviewRequestAllowed } from '../../src/main/browser-service.js';
import { WorkbenchLayoutStore } from '../../src/main/workbench-layout-store.js';

const req = createRequire(import.meta.url);

test('P1-12：布局持久化剥离本地令牌 URL、浏览器工具按会话隔离页签并脱敏本地 URL、本地预览禁外联', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-p12-'));
  try {
    const layoutPath = path.join(tmp, 'layout.json');
    const store = new WorkbenchLayoutStore({ filePath: layoutPath });
    const secretTokenUrl = 'http://127.0.0.1:43210/0123456789abcdef0123456789abcdef/index.html';
    store.apply({
      type: 'add-tab',
      input: {
        kind: 'browser',
        pane: 'primary',
        title: '本地预览',
        initialUrl: secretTokenUrl,
        sessionId: 'sess_a',
      },
    });
    store.flush();
    const persisted = fs.readFileSync(layoutPath, 'utf8');
    assert.equal(persisted.includes('0123456789abcdef0123456789abcdef'), false);
    assert.equal(persisted.includes('127.0.0.1:43210'), false);

    // sanitizeBrowserUrlForModel 脱敏本地预览与媒体令牌 URL
    assert.equal(sanitizeBrowserUrlForModel(secretTokenUrl), 'local-preview://index.html');
    assert.equal(
      sanitizeBrowserUrlForModel('jiushililu-media://file/abcdef123456'),
      'local-media://file',
    );
    assert.equal(sanitizeBrowserUrlForModel('https://example.com/docs'), 'https://example.com/docs');

    // isLocalPreviewRequestAllowed 仅放行当前 127.0.0.1 源，拦截外网外联
    assert.equal(
      isLocalPreviewRequestAllowed('http://127.0.0.1:43210', 'http://127.0.0.1:43210/tok/app.js'),
      true,
    );
    assert.equal(
      isLocalPreviewRequestAllowed('http://127.0.0.1:43210', 'https://evil.example.com/steal'),
      false,
    );
    assert.equal(
      isLocalPreviewRequestAllowed('http://127.0.0.1:43210', 'http://127.0.0.1:9999/other'),
      false,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('P1-12：browser_tab list 按会话隔离且不返回敏感本地令牌 URL', async () => {
  const pages = [
    {
      pageId: 'p_a',
      sessionId: 'sess_a',
      title: 'A',
      url: 'http://127.0.0.1:51234/deadbeefdeadbeefdeadbeefdeadbeef/app.html',
      loading: false,
      canGoBack: false,
      canGoForward: false,
      active: true,
      takenOver: false,
      error: null,
      errorDetail: null,
    },
    {
      pageId: 'p_b',
      sessionId: 'sess_b',
      title: 'B',
      url: 'https://secret.internal.example/private',
      loading: false,
      canGoBack: false,
      canGoForward: false,
      active: false,
      takenOver: false,
      error: null,
      errorDetail: null,
    },
  ];
  const port = {
    available: true,
    listPages: () => pages,
    listTabs: () => pages,
    getPage: (id: string) => pages.find((p) => p.pageId === id) ?? null,
    getActivePage: () => pages[0]!,
  } as unknown as BrowserPort;

  const res = (await runBrowserTool(
    {
      port,
      gate: {} as ExecutionGate,
      clock: { nowIso: () => '2026-11-25T00:00:00.000Z' },
      resolveWorkspaceRoot: () => process.cwd(),
    },
    'browser_tab',
    { action: 'list' },
    { sessionId: 'sess_a', turnId: 't1', callId: 'c1' },
  )) as { pages: Array<{ pageId: string; url: string }> };

  assert.equal(res.pages.length, 1);
  assert.equal(res.pages[0]!.pageId, 'p_a');
  assert.equal(res.pages[0]!.url, 'local-preview://app.html');
  assert.equal(res.pages[0]!.url.includes('deadbeef'), false);
});

test('P1-14：SQLite 预览取消全库 COUNT(*)、单元格字节上限截断标记与值级敏感信息脱敏', () => {
  const { DatabaseSync } = req('node:sqlite') as {
    DatabaseSync: new (p: string) => {
      exec(s: string): void;
      prepare(s: string): { run(...args: unknown[]): void };
      close(): void;
    };
  };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-p14-'));
  try {
    const dbPath = path.join(tmp, 'sample.sqlite');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT);
      CREATE VIEW v_notes AS SELECT id, body FROM notes;
    `);
    const fakeKey = 'sk' + '-valuelevelsecret1234567890abcd';
    const insert = db.prepare('INSERT INTO notes (body) VALUES (?)');
    insert.run(`normal text with leaked key ${fakeKey}`);
    insert.run('汉'.repeat(900));
    db.close();

    const res = previewSqliteDatabase({ filePath: dbPath, table: 'notes', limit: 10, offset: 0 });
    // 打开时不跑全库表/视图 COUNT(*)
    assert.equal(res.tables.every((t) => t.rowCount === null), true);
    // 非敏感列名 body 也会做值级脱敏
    const row0Body = String(res.rows[0]!.body);
    assert.equal(row0Body.includes(fakeKey), false);
    assert.equal(row0Body.includes('[REDACTED'), true);
    // 多字节汉字受字节上限约束并附带截断标记
    const row1Body = String(res.rows[1]!.body);
    assert.ok(row1Body.endsWith('…（已截断）'));
    assert.ok(Buffer.byteLength(row1Body, 'utf8') <= 2048);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('P1-15 & P2-05 & #6：根级文件 ZIP 正常解压、冲突预检与失败原子回滚零残留', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-zip-p18-'));
  try {
    // 1. P2-05：根级单文件（readme.txt）必须能正常解压
    const singleZip = encodeZip([{ name: 'readme.txt', data: Buffer.from('hello root', 'utf8') }]);
    const singleOut = path.join(tmp, 'single-out');
    const singleRes = extractZipToDir(singleZip, singleOut);
    assert.equal(singleRes.extractedFiles, 1);
    assert.equal(fs.readFileSync(path.join(singleOut, 'readme.txt'), 'utf8'), 'hello root');

    // 2. P1-15：ZIP 内重复条目拒绝且不创建任何残留目录
    const dupZip = encodeZip([
      { name: 'sub/a.txt', data: Buffer.from('1') },
      { name: 'sub/a.txt', data: Buffer.from('2') },
    ]);
    const dupOut = path.join(tmp, 'sample-multi');
    assert.throws(() => extractZipToDir(dupZip, dupOut), /重复/);
    assert.equal(fs.existsSync(dupOut), false, '失败后不应留下空 sample-multi 目录');

    // 3. #6：here 模式遇到磁盘已有同名文件时预检拒绝且不覆盖原文件、不留部分新建文件
    const hereDir = path.join(tmp, 'here');
    fs.mkdirSync(hereDir, { recursive: true });
    fs.writeFileSync(path.join(hereDir, 'keep.txt'), 'ORIGINAL', 'utf8');
    const conflictZip = encodeZip([
      { name: 'new-file.txt', data: Buffer.from('NEW') },
      { name: 'keep.txt', data: Buffer.from('OVERWRITE') },
    ]);
    const archivePath = path.join(hereDir, 'bundle.zip');
    fs.writeFileSync(archivePath, conflictZip);
    assert.throws(
      () =>
        extractArchive({
          archivePath,
          mode: 'here',
          validateTarget: () => {},
        }),
      /已存在同名文件/,
    );
    assert.equal(fs.readFileSync(path.join(hereDir, 'keep.txt'), 'utf8'), 'ORIGINAL');
    assert.equal(fs.existsSync(path.join(hereDir, 'new-file.txt')), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('#10：resolveBashExecutable Windows 探测优先级与缺失中文错误提示', () => {
  const customBash = 'D:\\CustomGit\\bin\\bash.exe';
  const gitAdjacentBash = 'D:\\Git\\bin\\bash.exe';
  const wslExe = 'C:\\Windows\\System32\\wsl.exe';

  // 1. 优先环境变量 JIUSHILILU_BASH_PATH
  assert.equal(
    resolveBashExecutable(
      { JIUSHILILU_BASH_PATH: customBash, GIT_BASH_PATH: gitAdjacentBash },
      (p) => p === customBash || p === gitAdjacentBash,
      'win32',
    ),
    customBash,
  );

  // 2. PATH 上 git.exe 相邻 ../bin/bash.exe
  assert.equal(
    resolveBashExecutable(
      { PATH: 'D:\\Git\\cmd;C:\\Windows\\System32' },
      (p) => p === 'D:\\Git\\cmd\\git.exe' || p === gitAdjacentBash || p === wslExe,
      'win32',
    ),
    gitAdjacentBash,
  );

  // 3. 兜底 wsl.exe
  assert.equal(
    resolveBashExecutable(
      { PATH: 'C:\\Windows\\System32', SystemRoot: 'C:\\Windows' },
      (p) => p === wslExe,
      'win32',
    ),
    wslExe,
  );

  // 4. 全缺失时抛清晰可读中文 validationError
  assert.throws(
    () => resolveBashExecutable({ PATH: '', SystemRoot: 'C:\\Windows' }, () => false, 'win32'),
    /未找到可用的 bash 可执行文件/,
  );
});

test('#10：runCommandTool(shell: "bash") 在可用环境下真实执行 bash 命令', async () => {
  let executable: string;
  try {
    executable = resolveBashExecutable();
  } catch {
    // 若宿主机无可用 bash（纯净容器），跳过实跑阶段（上方单元测试已覆盖全部探测分支）
    return;
  }
  assert.ok(executable.length > 0);

  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-bash-p18-'));
  try {
    const fakeSession: Session = {
      id: 'sess-bash-p18',
      title: 'Bash 实跑测试',
      projectId: null,
      workspaceRoot: tmpWs,
      status: 'idle',
      permissionMode: 'full',
      activeTurnId: null,
      draftText: '',
      draftUpdatedAt: null,
      workMode: 'chat',
      providerId: null,
      modelId: null,
      kind: 'main',
      parentSessionId: null,
      createdAt: '2026-11-25T00:00:00.000Z',
      updatedAt: '2026-11-25T00:00:00.000Z',
      pinnedAt: null,
      archivedAt: null,
      starredAt: null,
      sectionId: null,
      deletedAt: null,
    };
    const gate = new ExecutionGate({
      service: {
        storage: {
          getSession: () => fakeSession,
          listFileChanges: () => [],
        },
        requestAndAuditApproval: async (input) => {
          throw new Error(`full 模式不应请求审批: ${input.summary}`);
        },
      },
    });
    const runtime = {
      service: {
        storage: {
          getSession: () => fakeSession,
          listFileChanges: () => [],
        },
      },
      gate,
    } as unknown as Parameters<typeof runCommandTool>[0];

    const res = (await runCommandTool(
      runtime,
      { shell: 'bash', command: 'echo plan18-bash-ok' },
      { sessionId: fakeSession.id, turnId: 'turn-bash-1', callId: 'call-bash-1' },
    )) as Record<string, unknown>;

    assert.equal(res.ok, true);
    assert.equal(res.exitCode, 0);
    assert.equal(res.shell, 'bash');
    assert.ok(String(res.stdout).includes('plan18-bash-ok'));
  } finally {
    fs.rmSync(tmpWs, { recursive: true, force: true });
  }
});

test('S23, S25, S26, S27：浏览器网络/控制台诊断全字段清洗、SQLite 投影截断与视图分页 hasMore、ZIP 写中断零半成品', async () => {
  // 1. S23：browser_network / browser_console / browser_snapshot / browser_cookie / 无协议 title 全字段脱敏预览令牌
  const secretToken = '0123456789abcdef0123456789abcdef';
  const leakedBareUrl = `127.0.0.1:45678/${secretToken}/index.html`;
  const leakedNetUrl = `http://127.0.0.1:45678/${secretToken}/assets/app.js`;
  const fakePort = {
    available: true,
    getActivePage: () => ({
      pageId: 'p1',
      url: `http://${leakedBareUrl}`,
      title: leakedBareUrl,
      takenOver: false,
    }),
    getPage: () => null,
    listTabs: () => [
      {
        pageId: 'p1',
        url: `http://${leakedBareUrl}`,
        title: leakedBareUrl,
        active: true,
        takenOver: false,
        loading: false,
      },
    ],
    hasDomainGrant: () => true,
    readNetwork: async () => [
      {
        method: 'GET',
        url: leakedNetUrl,
        initiator: `script at ${leakedNetUrl}:10`,
        status: 200,
      },
    ],
    readConsole: async () => [
      {
        level: 'error',
        text: `Failed loading ${leakedNetUrl} and jiushililu-media://file/${secretToken}`,
      },
    ],
    snapshot: async () => ({
      pageId: 'p1',
      url: `http://${leakedBareUrl}`,
      title: leakedBareUrl,
      nodes: [{ ref: 'e1', role: 'link', name: `Go ${leakedBareUrl}` }],
      text: `Page at ${leakedNetUrl}`,
    }),
    readCookies: async () => [
      {
        name: 'preview',
        domain: '127.0.0.1',
        path: `/${secretToken}/`,
        value: `token=${leakedBareUrl}`,
      },
    ],
  } as unknown as BrowserPort;

  const toolRt = {
    port: fakePort,
    gate: {} as ExecutionGate,
    clock: { nowIso: () => '2026-11-25T00:00:00.000Z' },
    resolveWorkspaceRoot: () => process.cwd(),
  };

  const netRes = (await runBrowserTool(
    toolRt,
    'browser_network',
    { limit: 10 },
    { sessionId: 'sess_s23', turnId: 't1', callId: 'c1' },
  )) as { title: string; entries: Array<{ url: string; initiator: string }> };
  assert.equal(JSON.stringify(netRes).includes(secretToken), false);
  assert.equal(netRes.title, 'local-preview://index.html');
  assert.equal(netRes.entries[0]?.url, 'local-preview://app.js');

  const conRes = (await runBrowserTool(
    toolRt,
    'browser_console',
    { limit: 10 },
    { sessionId: 'sess_s23', turnId: 't1', callId: 'c2' },
  )) as { entries: Array<{ text: string }> };
  assert.equal(JSON.stringify(conRes).includes(secretToken), false);
  assert.ok(conRes.entries[0]?.text.includes('local-media://file'));

  const snapRes = await runBrowserTool(
    toolRt,
    'browser_snapshot',
    {},
    { sessionId: 'sess_s23', turnId: 't1', callId: 'c3' },
  );
  assert.equal(JSON.stringify(snapRes).includes(secretToken), false);

  const tabRes = await runBrowserTool(
    toolRt,
    'browser_tab',
    { action: 'list' },
    { sessionId: 'sess_s23', turnId: 't1', callId: 'c4' },
  );
  assert.equal(JSON.stringify(tabRes).includes(secretToken), false);

  const cookieRes = await runBrowserTool(
    toolRt,
    'browser_cookie',
    { includeValues: false },
    { sessionId: 'sess_s23', turnId: 't1', callId: 'c5' },
  );
  assert.equal(JSON.stringify(cookieRes).includes(secretToken), false);

  assert.equal(
    sanitizeBrowserDiagnosticsForModel({
      nested: {
        href: leakedNetUrl,
        bare: leakedBareUrl,
        encodedSlash: `http://127.0.0.1:45678/${secretToken}%2Findex.html`,
        suffixedToken: `http://127.0.0.1:45678/${secretToken}.html`,
      },
    }).nested.encodedSlash,
    'local-preview://page',
  );
  assert.equal(
    sanitizeBrowserDiagnosticsForModel(`http://127.0.0.1:45678/${secretToken}.html`),
    'local-preview://page',
  );

  // 2. S25 & S26：SQLite 视图多取一行返回 hasMore: true，大 BLOB/TEXT 与敏感列在 SQL 层受控投影
  const { DatabaseSync } = req('node:sqlite') as {
    DatabaseSync: new (p: string) => {
      exec(s: string): void;
      prepare(s: string): { run(...args: unknown[]): void };
      close(): void;
    };
  };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-s25-27-'));
  try {
    const dbPath = path.join(tmp, 'view-page.sqlite');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT, secret_token TEXT, payload BLOB, huge_text TEXT);
      CREATE VIEW v_items AS SELECT id, label, secret_token, payload, huge_text FROM items;
    `);
    const ins = db.prepare(
      'INSERT INTO items (label, secret_token, payload, huge_text) VALUES (?, ?, ?, ?)',
    );
    ins.run('r1', 'REAL_SECRET_VAL', Buffer.alloc(65536, 0xaa), 'X'.repeat(30000));
    ins.run('r2', null, Buffer.alloc(12, 0xbb), 'short');
    ins.run('r3', 'ANOTHER_SECRET', null, 'tail');
    db.close();

    const viewPage1 = previewSqliteDatabase({
      filePath: dbPath,
      table: 'v_items',
      limit: 2,
      offset: 0,
    });
    assert.equal(viewPage1.rows.length, 2);
    assert.equal(viewPage1.hasMore, true);
    assert.equal(viewPage1.rows[0]?.secret_token, '•••（已脱敏）');
    assert.equal(viewPage1.rows[1]?.secret_token, null);
    assert.equal(viewPage1.rows[0]?.payload, '<BLOB 65536 bytes>');
    assert.ok(String(viewPage1.rows[0]?.huge_text).endsWith('…（已截断）'));

    const viewPage2 = previewSqliteDatabase({
      filePath: dbPath,
      table: 'v_items',
      limit: 2,
      offset: 2,
    });
    assert.equal(viewPage2.rows.length, 1);
    assert.equal(viewPage2.hasMore, false);

    // 3. S27：ZIP 独占创建后写内容中途抛错 → 立即回滚删除半成品，不留残文件
    const zipBuf = encodeZip([
      { name: 'ok.txt', data: Buffer.from('first') },
      { name: 'fail-mid-write.txt', data: Buffer.from('partial-payload') },
    ]);
    const zipOutDir = path.join(tmp, 'zip-abort');
    const origWriteFileSync = fs.writeFileSync.bind(fs);
    let writeCalls = 0;
    const writeSpy = vi.spyOn(fs, 'writeFileSync').mockImplementation((file, data, opts) => {
      if (typeof file === 'number') {
        writeCalls += 1;
        if (writeCalls === 2) {
          throw Object.assign(new Error('ENOSPC: simulated mid-write failure'), { code: 'ENOSPC' });
        }
      }
      return origWriteFileSync(file as never, data as never, opts as never);
    });
    try {
      assert.throws(() => extractZipToDir(zipBuf, zipOutDir), /ENOSPC/);
      assert.equal(fs.existsSync(path.join(zipOutDir, 'ok.txt')), false);
      assert.equal(fs.existsSync(path.join(zipOutDir, 'fail-mid-write.txt')), false);
      assert.equal(fs.existsSync(zipOutDir), false);
    } finally {
      writeSpy.mockRestore();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('S23：单段/末段令牌回环 URL 脱敏为 page、对象键名脱敏与 depth > 8 超深子树截断', () => {
  const token32 = 'abcdef0123456789abcdef0123456789';

  // 单段及带尾斜杠回环 URL 绝不能暴露为 local-preview://<token>
  assert.equal(sanitizeBrowserUrlForModel(`http://127.0.0.1:45678/${token32}`), 'local-preview://page');
  assert.equal(sanitizeBrowserUrlForModel(`http://127.0.0.1:45678/${token32}/`), 'local-preview://page');
  assert.equal(sanitizeBrowserUrlForModel(`127.0.0.1:45678/${token32}`), 'local-preview://page');
  assert.equal(
    sanitizeBrowserUrlForModel(`http://localhost:45678/${token32}/nested/${token32}`),
    'local-preview://page',
  );
  assert.equal(
    sanitizeBrowserTextForModel(`Failed loading http://127.0.0.1:45678/${token32}?k=1`),
    'Failed loading local-preview://page',
  );

  // 对象键名中的本地预览/媒体令牌同样必须脱敏
  const keySanitized = sanitizeBrowserDiagnosticsForModel({
    [`http://127.0.0.1:45678/${token32}/index.html`]: 'entry',
    [`http://127.0.0.1:45678/${token32}`]: 'root',
    [`jiushililu-media://file/${token32}`]: 'media',
  }) as Record<string, unknown>;
  assert.equal(JSON.stringify(keySanitized).includes(token32), false);
  assert.equal(keySanitized['local-preview://index.html'], 'entry');
  assert.equal(keySanitized['local-preview://page'], 'root');
  assert.equal(keySanitized['local-media://file'], 'media');

  // 深度 > 8 时必须截断为 '[depth-truncated]'，绝不原样返回超深子树
  let deep: Record<string, unknown> = {
    leaked: `http://127.0.0.1:45678/${token32}/deep.html`,
  };
  for (let i = 9; i >= 1; i -= 1) {
    deep = { [`level${i}`]: deep };
  }
  const sanitizedDeep = sanitizeBrowserDiagnosticsForModel(deep) as Record<string, unknown>;
  assert.equal(JSON.stringify(sanitizedDeep).includes(token32), false);
  let cursor: unknown = sanitizedDeep;
  for (let i = 1; i <= 9; i += 1) {
    cursor = (cursor as Record<string, unknown>)[`level${i}`];
  }
  assert.equal(cursor, '[depth-truncated]');
});

test('S23：外部完整 URL 参数/路径中嵌套的明文与百分号编码本地预览及媒体令牌全量清洗', () => {
  const token32 = '0123456789abcdef0123456789abcdef';
  const plainNested = `http://127.0.0.1:45678/${token32}/secret.html`;
  const encodedNested = encodeURIComponent(plainNested);
  const plainMedia = `jiushililu-media://file/${token32}`;
  const encodedMedia = encodeURIComponent(plainMedia);
  const encodedIpv6 = encodeURIComponent(`http://[::1]:45678/${token32}`);

  const externalPlainUrl = `https://example.com/jump?next=${plainNested}&media=${plainMedia}&keep=ok`;
  const externalEncodedUrl = `https://example.com/jump?next=${encodedNested}&media=${encodedMedia}&v6=${encodedIpv6}&keep=ok`;

  // sanitizeBrowserUrlForModel 不可因外层为普通外部域名而早退泄漏内部令牌
  const sanitizedPlainUrl = sanitizeBrowserUrlForModel(externalPlainUrl);
  assert.equal(sanitizedPlainUrl.includes(token32), false);
  assert.equal(sanitizedPlainUrl.includes('127.0.0.1'), false);
  assert.equal(sanitizedPlainUrl.includes('jiushililu-media://'), false);
  assert.equal(
    sanitizedPlainUrl,
    'https://example.com/jump?next=local-preview://secret.html&media=local-media://file&keep=ok',
  );

  const sanitizedEncodedUrl = sanitizeBrowserUrlForModel(externalEncodedUrl);
  assert.equal(sanitizedEncodedUrl.includes(token32), false);
  assert.equal(sanitizedEncodedUrl.includes('127.0.0.1'), false);
  assert.equal(sanitizedEncodedUrl.includes('jiushililu-media'), false);
  assert.equal(
    sanitizedEncodedUrl,
    'https://example.com/jump?next=local-preview://secret.html&media=local-media://file&v6=local-preview://page&keep=ok',
  );

  // sanitizeBrowserTextForModel 与 sanitizeBrowserDiagnosticsForModel 对无空格外层 URL 同步零残留清洗
  assert.equal(sanitizeBrowserTextForModel(externalPlainUrl), sanitizedPlainUrl);
  assert.equal(sanitizeBrowserTextForModel(externalEncodedUrl), sanitizedEncodedUrl);

  const diag = sanitizeBrowserDiagnosticsForModel({
    redirect: externalEncodedUrl,
    nested: { raw: externalPlainUrl },
  });
  assert.equal(JSON.stringify(diag).includes(token32), false);
  assert.equal(diag.redirect, sanitizedEncodedUrl);
  assert.equal(diag.nested.raw, sanitizedPlainUrl);
});

test('S25：含内嵌 NUL (\\0) 的 50KB 超大 TEXT 严格按 CAST(col AS BLOB) 字节上限截断并脱敏', () => {
  const { DatabaseSync } = req('node:sqlite') as {
    DatabaseSync: new (p: string) => {
      exec(s: string): void;
      prepare(s: string): { run(...args: unknown[]): void };
      close(): void;
    };
  };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-s25-nul-'));
  try {
    const dbPath = path.join(tmp, 'nul-text.sqlite');
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE nul_notes (id INTEGER PRIMARY KEY, body TEXT);');
    const ins = db.prepare('INSERT INTO nul_notes (body) VALUES (?)');
    const bigNulText = `head\0${'Z'.repeat(50_000)}`;
    const secretAfterNul = `prefix\0${'sk'}-embeddednulsecret1234567890abcd`;
    ins.run(bigNulText);
    ins.run(secretAfterNul);
    db.close();

    const res = previewSqliteDatabase({ filePath: dbPath, table: 'nul_notes', limit: 10, offset: 0 });
    const cell0 = String(res.rows[0]?.body);
    assert.ok(cell0.endsWith('…（已截断）'));
    assert.equal(cell0.includes('\0'), false);
    assert.ok(Buffer.byteLength(cell0, 'utf8') <= 2048);

    const cell1 = String(res.rows[1]?.body);
    assert.equal(cell1.includes('\0'), false);
    assert.equal(cell1.includes('embeddednulsecret'), false);
    assert.equal(cell1.includes('[REDACTED'), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('S29：实时草稿内存镜像 0ms 取值（含显式空串清除覆盖旧草稿）', async () => {
  const {
    getLiveNewSessionDraftSnapshot,
    migrateDataDir,
    setLiveNewSessionDraftSnapshot,
  } = await vi.importActual<{
    getLiveNewSessionDraftSnapshot: () => string;
    migrateDataDir: (targetDir: string, overrideDraft?: string) => Promise<unknown>;
    setLiveNewSessionDraftSnapshot: (text: string) => void;
  }>('../../src/renderer/src/services/host-bridge');
  const prevWindow = (globalThis as { window?: unknown }).window;
  const storageMap = new Map<string, string>();
  const migrateCalls: Array<Record<string, unknown>> = [];
  (globalThis as { window?: unknown }).window = {
    localStorage: {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => {
        storageMap.set(k, v);
      },
      removeItem: (k: string) => {
        storageMap.delete(k);
      },
    },
    jiushililu: {
      migrateDataDir: async (input: Record<string, unknown>) => {
        migrateCalls.push(input);
        return {
          migrated: true,
          previousDataDir: 'D:/Old',
          targetDataDir: String(input.targetDir ?? ''),
          localConfigPath: 'D:/local-config.json',
          copiedFileCount: 1,
          copiedBytes: 10,
          dbSha256: 'abc',
          dbVerified: true,
          needsRestart: true,
          warnings: [],
          message: 'ok',
        };
      },
    },
  };

  try {
    // 1. 尚无内存快照且 localStorage 为空时，不附带 newSessionDraft
    await migrateDataDir('E:/TargetA');
    assert.deepEqual(migrateCalls.at(-1), { targetDir: 'E:/TargetA' });

    // 2. 0ms 写入内存快照（localStorage 仍为空），迁移立刻带走最新草稿
    setLiveNewSessionDraftSnapshot('尚未落盘的实时草稿');
    assert.equal(getLiveNewSessionDraftSnapshot(), '尚未落盘的实时草稿');
    await migrateDataDir('E:/TargetB');
    assert.deepEqual(migrateCalls.at(-1), {
      targetDir: 'E:/TargetB',
      newSessionDraft: '尚未落盘的实时草稿',
    });

    // 3. 用户刚清空为 ""（即使 localStorage 仍有旧缓存），迁移也显式传递 newSessionDraft: "" 清除宿主旧草稿
    storageMap.set('jiushililu.new-session-draft', '旧缓存草稿');
    setLiveNewSessionDraftSnapshot('');
    assert.equal(getLiveNewSessionDraftSnapshot(), '');
    await migrateDataDir('E:/TargetC');
    assert.deepEqual(migrateCalls.at(-1), {
      targetDir: 'E:/TargetC',
      newSessionDraft: '',
    });

    // 4. 显式传入 overrideDraft === "" 同样优先传递空串
    setLiveNewSessionDraftSnapshot('非空快照');
    await migrateDataDir('E:/TargetD', '');
    assert.deepEqual(migrateCalls.at(-1), {
      targetDir: 'E:/TargetD',
      newSessionDraft: '',
    });
  } finally {
    if (prevWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  }
});
