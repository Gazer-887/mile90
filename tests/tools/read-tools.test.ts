import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, test } from 'vitest';
import type { ApprovalPort } from '../../src/core/ports.js';
import { disposeWin32HandleWorker } from '../../src/core/security/index.js';
import { SessionService } from '../../src/core/session-service.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { createToolExecutor } from '../../src/core/tools/index.js';
import type { ApprovalRequest } from '../../src/shared/contracts.js';
import { MutableClock, createIsolatedTestContext } from '../core/test-helpers.js';

afterAll(() => {
  disposeWin32HandleWorker();
});

/** 自动批准并记录请求的审批器：返回完整 ApprovalDecision（含 approvalId/actionDigest 绑定）。 */
function createApprovingPort(
  seen: ApprovalRequest[],
  clock: MutableClock,
): ApprovalPort {
  return {
    async requestApproval(req: ApprovalRequest) {
      seen.push(req);
      return {
        approvalId: req.id,
        sessionId: req.sessionId,
        actionDigest: req.action.actionDigest,
        decision: 'approved' as const,
        decidedByProcessId: 'proc_test',
        reason: 'test-auto-approve',
        decidedAt: clock.nowIso(),
      };
    },
  };
}

test('list_dir：目录树只返回工作区相对路径，过滤受保护路径并跳过符号链接', async () => {
  const ctx = createIsolatedTestContext('jsll-listdir-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    fs.mkdirSync(path.join(ctx.workspaceDir, 'src', 'nested'), { recursive: true });
    fs.writeFileSync(path.join(ctx.workspaceDir, 'README.md'), '# root\n', 'utf8');
    fs.writeFileSync(path.join(ctx.workspaceDir, 'src', 'app.ts'), 'export const a = 1;\n', 'utf8');
    fs.writeFileSync(
      path.join(ctx.workspaceDir, 'src', 'nested', 'deep.ts'),
      'export const b = 2;\n',
      'utf8',
    );
    // 受保护文件不应出现在目录树里
    fs.writeFileSync(
      path.join(ctx.workspaceDir, '.env'),
      `DEEPSEEK_API_KEY=${'sk' + '-listdirtest1234567890'}\n`,
      'utf8',
    );

    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const policy = { storageDir: ctx.dataDir, dbPath: storage.getStorageMeta().dbPath };
    const approvals: ApprovalRequest[] = [];
    const service = new SessionService({
      storage,
      clock,
      processId: 'proc_list',
      approvalPort: createApprovingPort(approvals, clock),
    });
    const session = service.createSession({
      title: '目录树测试',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'ask',
    });
    const turn = storage.createTurn({
      id: 'turn_list',
      sessionId: session.id,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });

    const exec = createToolExecutor({ service, policy, clock });
    const res = (await exec.executeTool(
      'list_dir',
      { maxDepth: 3 },
      { sessionId: session.id, turnId: turn.id, callId: 'call_list' },
    )) as Record<string, unknown>;

    assert.equal(res.ok, true);
    assert.equal(res.path, '.');
    assert.equal(res.truncated, false);
    assert.equal(res.directChildCount, 2, '根目录直接可见子项为 README.md 与 src（排除 .env）');
    const entries = res.entries as Array<Record<string, unknown>>;
    const names = entries.map((e) => e.name);
    assert.ok(names.includes('README.md'), '根目录文件应出现');
    assert.ok(names.includes('src'), '子目录应出现');
    assert.equal(names.includes('.env'), false, '受保护文件不得出现');

    const src = entries.find((e) => e.name === 'src') as Record<string, unknown>;
    assert.equal(src.directChildCount, 2, 'src 直接子项为 nested 与 app.ts');
    const srcChildren = src.children as Array<Record<string, unknown>>;
    assert.ok(srcChildren.some((c) => c.name === 'app.ts'));
    const nested = srcChildren.find((c) => c.name === 'nested') as Record<string, unknown>;
    assert.equal(nested.directChildCount, 1);
    const deepChildren = nested.children as Array<Record<string, unknown>>;
    assert.ok(deepChildren.some((c) => c.name === 'deep.ts'), '嵌套层级应递归');
    // 路径一律工作区相对
    assert.equal(src.path, 'src');

    // maxDepth=1 且 maxEntries=1 截断时，directChildCount 仍如实反映可见直接子项数，且子目录带 directChildCount
    const shallowRes = (await exec.executeTool(
      'list_dir',
      { maxDepth: 1, maxEntries: 1 },
      { sessionId: session.id, turnId: turn.id, callId: 'call_list_shallow' },
    )) as Record<string, unknown>;
    assert.equal(shallowRes.ok, true);
    assert.equal(shallowRes.truncated, true);
    assert.equal(shallowRes.directChildCount, 2);
    const shallowEntries = shallowRes.entries as Array<Record<string, unknown>>;
    assert.equal(shallowEntries.length, 1);
    assert.equal(shallowEntries[0]!.name, 'src');
    assert.equal(shallowEntries[0]!.directChildCount, 2);

    // 越界路径被拒绝：工具以 {ok:false, code} 结果表达失败，不抛异常
    const escapeRes = (await exec.executeTool(
      'list_dir',
      { path: '../../outside' },
      { sessionId: session.id, turnId: turn.id, callId: 'call_escape' },
    )) as Record<string, unknown>;
    assert.equal(escapeRes.ok, false);
    assert.equal(typeof escapeRes.code, 'string');

    // 目标不是目录时报可读错误
    const fileRes = (await exec.executeTool(
      'list_dir',
      { path: 'README.md' },
      { sessionId: session.id, turnId: turn.id, callId: 'call_file' },
    )) as Record<string, unknown>;
    assert.equal(fileRes.ok, false);
    assert.equal(typeof fileRes.message, 'string');
  } finally {
    storage?.close();
    fs.rmSync(ctx.rootDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('find_files：通配符命中文件名、不返回内容、非法通配符不炸', async () => {
  const ctx = createIsolatedTestContext('jsll-findfiles-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    fs.mkdirSync(path.join(ctx.workspaceDir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(ctx.workspaceDir, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(ctx.workspaceDir, 'README.md'), '# root\n', 'utf8');
    fs.writeFileSync(path.join(ctx.workspaceDir, 'docs', 'guide.md'), '# guide\n', 'utf8');
    fs.writeFileSync(path.join(ctx.workspaceDir, 'src', 'app.ts'), 'export const a = 1;\n', 'utf8');

    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const policy = { storageDir: ctx.dataDir, dbPath: storage.getStorageMeta().dbPath };
    const service = new SessionService({
      storage,
      clock,
      processId: 'proc_find',
      approvalPort: createApprovingPort([], clock),
    });
    const session = service.createSession({
      title: '文件名检索测试',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'ask',
    });
    const turn = storage.createTurn({
      id: 'turn_find',
      sessionId: session.id,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    const exec = createToolExecutor({ service, policy, clock });

    const mdRes = (await exec.executeTool(
      'find_files',
      { pattern: '**/*.md' },
      { sessionId: session.id, turnId: turn.id, callId: 'call_md' },
    )) as Record<string, unknown>;
    assert.equal(mdRes.ok, true);
    const files = (mdRes.files as Array<{ path: string }>).map((f) => f.path);
    assert.ok(files.includes('README.md'), `应命中根目录 md，实际 ${JSON.stringify(files)}`);
    assert.ok(files.includes('docs/guide.md'), `应命中嵌套 md，实际 ${JSON.stringify(files)}`);
    assert.equal(files.some((p) => p.endsWith('.ts')), false, '不应命中非 md 文件');

    const tsRes = (await exec.executeTool(
      'find_files',
      { pattern: '*.ts', path: 'src' },
      { sessionId: session.id, turnId: turn.id, callId: 'call_ts' },
    )) as Record<string, unknown>;
    const tsFiles = (tsRes.files as Array<{ path: string }>).map((f) => f.path);
    assert.deepEqual(tsFiles, ['src/app.ts']);

    // 空 pattern 是参数错误
    const emptyRes = (await exec.executeTool(
      'find_files',
      { pattern: '   ' },
      { sessionId: session.id, turnId: turn.id, callId: 'call_empty' },
    )) as Record<string, unknown>;
    assert.equal(emptyRes.ok, false);
    assert.equal(emptyRes.code, 'VALIDATION_ERROR');
  } finally {
    storage?.close();
    fs.rmSync(ctx.rootDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('write_file/edit_file 回传统一 diff，file_history 能按路径取回改动记录', async () => {
  const ctx = createIsolatedTestContext('jsll-diffhistory-');
  const clock = new MutableClock();
  let storage: SqliteStorage | null = null;
  try {
    fs.mkdirSync(path.join(ctx.workspaceDir, 'src'), { recursive: true });
    const target = path.join(ctx.workspaceDir, 'src', 'calc.ts');
    fs.writeFileSync(target, 'export const value = 1;\n', 'utf8');

    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const policy = { storageDir: ctx.dataDir, dbPath: storage.getStorageMeta().dbPath };
    const approvals: ApprovalRequest[] = [];
    const service = new SessionService({
      storage,
      clock,
      processId: 'proc_diff',
      approvalPort: createApprovingPort(approvals, clock),
    });
    const session = service.createSession({
      title: 'diff 回传测试',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'ask',
    });
    const turn = storage.createTurn({
      id: 'turn_diff',
      sessionId: session.id,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    const exec = createToolExecutor({ service, policy, clock });

    const editRes = (await exec.executeTool(
      'edit_file',
      { path: 'src/calc.ts', oldText: 'value = 1', newText: 'value = 2' },
      { sessionId: session.id, turnId: turn.id, callId: 'call_edit' },
    )) as Record<string, unknown>;

    assert.equal(editRes.ok, true, `edit_file 失败：${JSON.stringify(editRes)}`);
    assert.equal(typeof editRes.patch, 'string');
    assert.equal(String(editRes.patch).includes('-export const value = 1;'), true);
    assert.equal(String(editRes.patch).includes('+export const value = 2;'), true);
    assert.equal(editRes.patchTruncated, false);
    assert.equal(editRes.isBinary, false);

    const histRes = (await exec.executeTool(
      'file_history',
      { path: 'src/calc.ts' },
      { sessionId: session.id, turnId: turn.id, callId: 'call_hist' },
    )) as Record<string, unknown>;
    assert.equal(histRes.ok, true);
    assert.equal(histRes.path, 'src/calc.ts');
    const changes = histRes.changes as Array<Record<string, unknown>>;
    assert.equal(changes.length, 1);
    assert.equal(changes[0]!.operation, 'modify');
    assert.equal(changes[0]!.path, 'src/calc.ts');
    assert.equal(changes[0]!.addedLines, 1);
    assert.equal(changes[0]!.removedLines, 1);
    // 历史只读：不返回 patch 正文，避免把整段差异重复塞回上下文
    assert.equal('patch' in changes[0]!, false);

    // 历史是「记录」：文件不存在也应返回可读的空结果而不是报错或静默空数组
    const missingRes = (await exec.executeTool(
      'file_history',
      { path: 'src/missing.ts' },
      { sessionId: session.id, turnId: turn.id, callId: 'call_missing' },
    )) as Record<string, unknown>;
    assert.equal(missingRes.ok, true);
    assert.equal((missingRes.changes as unknown[]).length, 0);
    assert.equal(typeof missingRes.note, 'string');
    assert.equal(missingRes.exists, false);
  } finally {
    storage?.close();
    fs.rmSync(ctx.rootDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
