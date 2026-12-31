import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, test, vi } from 'vitest';
import { isCoreError } from '../../src/core/errors.js';
import type { ApprovalPort } from '../../src/core/ports.js';
import { SessionService } from '../../src/core/session-service.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import {
  classifyProtectedPath,
  disposeWin32HandleWorker,
} from '../../src/core/security/index.js';
import type * as SecurityModule from '../../src/core/security/index.js';
import { createToolExecutor, createWorkbenchFsPort } from '../../src/core/tools/index.js';
import type {
  ApprovalDecision,
  ApprovalRequest,
  WorkbenchTreeNode,
} from '../../src/shared/contracts.js';
import { MutableClock, createIsolatedTestContext } from '../core/test-helpers.js';

/**
 * 计数探针：safeReadFileWithHandle 是文件工具读取文件内容的唯一入口
 * （read_file / write_file / edit_file / search_code / 工作台读取都经它）。
 * H2-2 要求「受保护路径在任何字节被读取前必须先取得该次操作的批准」，
 * 因此用它在文件级统计内容读取次数，并用同一个序列核对「批准先于读取」。
 */
const probe = vi.hoisted(() => ({
  contentReads: 0,
  sequence: [] as string[],
}));

vi.mock('../../src/core/security/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof SecurityModule>();
  return {
    ...actual,
    safeReadFileWithHandle: async (
      ...args: Parameters<typeof actual.safeReadFileWithHandle>
    ) => {
      probe.contentReads += 1;
      probe.sequence.push('content-read');
      return await actual.safeReadFileWithHandle(...args);
    },
  };
});

afterAll(() => {
  disposeWin32HandleWorker();
});

function cleanupRoot(rootDir: string): void {
  fs.rmSync(rootDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}

interface Fixture {
  ctx: ReturnType<typeof createIsolatedTestContext>;
  storage: SqliteStorage;
  service: SessionService;
  sessionId: string;
  turnId: string;
  policy: { storageDir: string; dbPath: string };
  requests: ApprovalRequest[];
  close(): void;
}

function createFixture(options: {
  prefix: string;
  decision: 'approved' | 'denied';
  clock: MutableClock;
  permissionMode?: 'ask' | 'autoEdit' | 'readOnly';
}): Fixture {
  const ctx = createIsolatedTestContext(options.prefix);
  const storage = new SqliteStorage({
    dataDir: ctx.dataDir,
    workspaceRoots: [ctx.workspaceDir],
    requireTestMarker: true,
    clock: options.clock,
  });
  const requests: ApprovalRequest[] = [];
  const approvalPort: ApprovalPort = {
    async requestApproval(request: ApprovalRequest): Promise<ApprovalDecision> {
      probe.sequence.push('approval-request');
      requests.push(request);
      return {
        approvalId: request.id,
        sessionId: request.sessionId,
        actionDigest: request.action.actionDigest,
        decision: options.decision,
        decidedByProcessId: 'proc_probe',
        reason: options.decision === 'approved' ? 'approved' : 'denied-by-probe',
        decidedAt: options.clock.nowIso(),
      };
    },
  };
  const service = new SessionService({
    storage,
    approvalPort,
    clock: options.clock,
    processId: 'proc_probe',
  });
  const session = service.createSession({
    title: '受保护读取顺序测试',
    workspaceRoot: ctx.workspaceDir,
    permissionMode: options.permissionMode ?? 'ask',
  });
  const turn = storage.createTurn({
    id: `turn_${options.prefix.replace(/[^a-zA-Z0-9]/g, '')}`,
    sessionId: session.id,
    providerId: 'deepseek',
    modelId: 'deepseek-chat',
  });
  return {
    ctx,
    storage,
    service,
    sessionId: session.id,
    turnId: turn.id,
    policy: { storageDir: ctx.dataDir, dbPath: storage.getStorageMeta().dbPath },
    requests,
    close() {
      storage.close();
      cleanupRoot(ctx.rootDir);
    },
  };
}

test('受保护文件在批准前零读取：拒绝审批时不得形成内容探测 oracle（edit_file）', async () => {
  const clock = new MutableClock();
  probe.contentReads = 0;
  probe.sequence.length = 0;
  const fx = createFixture({ prefix: 'jsll-pre-edit-', decision: 'denied', clock });
  try {
    const envPath = path.join(fx.ctx.workspaceDir, '.env');
    const envBody = 'ROTATION=1\nROTATION=2\nDEEPSEEK_API_KEY=synthetic-placeholder\n';
    fs.writeFileSync(envPath, envBody, 'utf8');
    const exec = createToolExecutor({
      service: fx.service,
      policy: fx.policy,
      clock,
    });

    const context = { sessionId: fx.sessionId, turnId: fx.turnId, callId: 'call_probe_1' };

    // 1. oldText 不存在：修复前会返回「未找到精确匹配的 oldText」，即用错误文案反推内容
    let noMatchError: unknown = null;
    try {
      await exec.executeTool(
        'edit_file',
        { path: '.env', oldText: 'TEXT_THAT_DOES_NOT_EXIST', newText: 'x' },
        context,
      );
    } catch (err) {
      noMatchError = err;
    }
    assert.ok(
      isCoreError(noMatchError) && noMatchError.code === 'APPROVAL_DENIED',
      `拒绝审批时必须返回 APPROVAL_DENIED，实际：${String(noMatchError)}`,
    );
    const noMatchMessage = (noMatchError as Error).message;
    assert.equal(noMatchMessage.includes('未找到'), false, '不得泄露 oldText 匹配结论');
    assert.equal(/\d+\s*处匹配/.test(noMatchMessage), false, '不得泄露匹配处数');
    assert.ok(noMatchMessage.includes('.env') || noMatchMessage.includes('受保护'));

    // 2. oldText 存在多处：修复前会返回「找到 N 处匹配」，同样构成内容探测。
    // 独立探针用独立轮次：无活跃 run 时，第一次拒绝会把当前轮次置为终态（独立审批语义），
    // 复用同一轮次会命中「迟到写入」守卫而非审批本身。真实产品里工具审批发生在活跃 run 内、
    // 拒绝不终止轮次；此处新建轮次以让第二个探针真实触达审批，安全断言不变。
    const turn2 = fx.storage.createTurn({
      id: 'turn_pre_edit_probe2',
      sessionId: fx.sessionId,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    const context2 = { sessionId: fx.sessionId, turnId: turn2.id, callId: 'call_probe_2' };
    let multiError: unknown = null;
    try {
      await exec.executeTool(
        'edit_file',
        { path: '.env', oldText: 'ROTATION', newText: 'x' },
        context2,
      );
    } catch (err) {
      multiError = err;
    }
    assert.ok(
      isCoreError(multiError) && multiError.code === 'APPROVAL_DENIED',
      `拒绝审批时必须返回 APPROVAL_DENIED，实际：${String(multiError)}`,
    );
    assert.equal(/\d+\s*处匹配/.test((multiError as Error).message), false);

    // 3. 受保护写入必须先审批、且批准前不得有任何内容读取
    assert.equal(fx.requests.length >= 1, true, '受保护写入必须先发起审批');
    assert.equal(
      probe.contentReads,
      0,
      '审批被拒时不得读取受保护文件任何字节（含 hash 与匹配计数）',
    );
    const firstRequest = fx.requests[0]!;
    assert.equal(firstRequest.isProtectedPath, true);
    assert.equal(firstRequest.sendsToModel, true, '读取受保护内容必须显式标注发送给模型');
    assert.ok(firstRequest.summary.includes('.env'));
    assert.ok(
      firstRequest.consequence.includes('读取'),
      `审批后果需如实说明将读取受保护文件内容：${firstRequest.consequence}`,
    );
    assert.ok(
      firstRequest.consequence.includes('外部模型'),
      `审批后果需如实说明内容将发送给外部模型：${firstRequest.consequence}`,
    );
    assert.equal(fs.readFileSync(envPath, 'utf8'), envBody, '拒绝后磁盘必须零改动');
    assert.equal(fx.storage.listFileChanges(fx.sessionId).length, 0);
  } finally {
    fx.close();
  }
});

test('受保护写入在批准前零读取：拒绝审批时 read/write 均不读取现有内容（write_file）', async () => {
  const clock = new MutableClock();
  probe.contentReads = 0;
  probe.sequence.length = 0;
  const fx = createFixture({ prefix: 'jsll-pre-write-', decision: 'denied', clock });
  try {
    const pemPath = path.join(fx.ctx.workspaceDir, 'private.pem');
    const pemBody = 'SENSITIVE_CERTIFICATE_BODY\n';
    fs.writeFileSync(pemPath, pemBody, 'utf8');
    const exec = createToolExecutor({ service: fx.service, policy: fx.policy, clock });

    const proposed = Array.from({ length: 32 }, (_, index) => `拟写入第 ${index + 1} 行`).join(String.fromCharCode(10));
    await assert.rejects(
      () =>
        exec.executeTool(
          'write_file',
          { path: 'private.pem', content: proposed },
          { sessionId: fx.sessionId, turnId: fx.turnId, callId: 'call_w_probe' },
        ),
      (err) => isCoreError(err) && err.code === 'APPROVAL_DENIED',
    );
    assert.match(fx.requests[0]?.consequence ?? '', /[+] 拟写入第 32 行/);
    assert.ok(!fx.requests[0]?.consequence.includes(pemBody.trim()));
    assert.equal(
      probe.contentReads,
      0,
      '审批被拒时不得为计算 beforeHash 而读取受保护文件',
    );
    assert.equal(fs.readFileSync(pemPath, 'utf8'), pemBody, '拒绝后磁盘必须零改动');
  } finally {
    fx.close();
  }
});

test('受保护文件批准后仍可正常编辑：批准请求先于任何内容读取', async () => {
  const clock = new MutableClock();
  probe.contentReads = 0;
  probe.sequence.length = 0;
  const fx = createFixture({ prefix: 'jsll-pre-ok-', decision: 'approved', clock });
  try {
    const envPath = path.join(fx.ctx.workspaceDir, '.env');
    fs.writeFileSync(envPath, 'FLAG=old\n', 'utf8');
    const exec = createToolExecutor({ service: fx.service, policy: fx.policy, clock });

    const res = (await exec.executeTool(
      'edit_file',
      { path: '.env', oldText: 'FLAG=old', newText: 'FLAG=new' },
      { sessionId: fx.sessionId, turnId: fx.turnId, callId: 'call_ok_probe' },
    )) as Record<string, unknown>;

    assert.equal(res.ok, true);
    assert.equal(res.replacements, 1);
    assert.equal(fs.readFileSync(envPath, 'utf8'), 'FLAG=new\n');
    assert.equal(probe.contentReads >= 1, true, '批准后必须真实读取内容以完成编辑');
    assert.equal(
      probe.sequence.indexOf('approval-request'),
      0,
      `批准必须先于内容读取，实际序列：${probe.sequence.join(' -> ')}`,
    );
    assert.equal(probe.sequence.includes('content-read'), true);
  } finally {
    fx.close();
  }
});

test('新建受保护文件同样先审批后落盘：拒绝时零字节写入', async () => {
  const clock = new MutableClock();
  probe.contentReads = 0;
  probe.sequence.length = 0;
  const fx = createFixture({ prefix: 'jsll-pre-new-', decision: 'denied', clock });
  try {
    const exec = createToolExecutor({ service: fx.service, policy: fx.policy, clock });
    const target = path.join(fx.ctx.workspaceDir, 'secrets.yaml');

    await assert.rejects(
      () =>
        exec.executeTool(
          'write_file',
          { path: 'secrets.yaml', content: 'token: synthetic\n' },
          { sessionId: fx.sessionId, turnId: fx.turnId, callId: 'call_new_probe' },
        ),
      (err) => isCoreError(err) && err.code === 'APPROVAL_DENIED',
    );
    assert.equal(fs.existsSync(target), false, '未批准不得创建受保护文件');
    assert.equal(probe.contentReads, 0);
    const request = fx.requests[0]!;
    assert.equal(request.isProtectedPath, true);
    assert.equal(request.action.actionType, 'write');
    assert.ok(request.consequence.includes('创建'));
  } finally {
    fx.close();
  }
});

test('非受保护文件保持既有审批顺序与语义：审批前读取以计算 beforeHash/beforeText', async () => {
  const clock = new MutableClock();
  probe.contentReads = 0;
  probe.sequence.length = 0;
  const fx = createFixture({ prefix: 'jsll-pre-normal-', decision: 'denied', clock });
  try {
    const normalPath = path.join(fx.ctx.workspaceDir, 'normal.ts');
    fs.writeFileSync(normalPath, 'export const a = 1;\n', 'utf8');
    const exec = createToolExecutor({ service: fx.service, policy: fx.policy, clock });

    await assert.rejects(
      () =>
        exec.executeTool(
          'write_file',
          { path: 'normal.ts', content: 'export const a = 2;\n' },
          { sessionId: fx.sessionId, turnId: fx.turnId, callId: 'call_normal_probe' },
        ),
      (err) => isCoreError(err) && err.code === 'APPROVAL_DENIED',
    );
    assert.equal(
      probe.contentReads,
      1,
      '普通路径保持既有顺序：为计算 beforeHash 先读取一次，再进入审批',
    );
    assert.equal(fs.readFileSync(normalPath, 'utf8'), 'export const a = 1;\n');
    const request = fx.requests[0]!;
    assert.equal(request.isProtectedPath, false);
    assert.equal(request.action.beforeContentHash !== null, true, '普通路径审批应带 beforeHash 绑定');
  } finally {
    fx.close();
  }
});

test('工作台目录树不得暴露受保护文件：可见性与 read_file 一致', async () => {
  const clock = new MutableClock();
  const fx = createFixture({ prefix: 'jsll-pre-tree-', decision: 'denied', clock });
  try {
    const ws = fx.ctx.workspaceDir;
    fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
    fs.mkdirSync(path.join(ws, '.git'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'src', 'hello.ts'), 'export const hi = 1;\n', 'utf8');
    fs.writeFileSync(path.join(ws, '.env'), 'SECRET=synthetic\n', 'utf8');
    fs.writeFileSync(path.join(ws, '.npmrc'), '//registry/:_authToken=synthetic\n', 'utf8');
    fs.writeFileSync(path.join(ws, 'private.pem'), 'CERT\n', 'utf8');
    fs.writeFileSync(path.join(ws, 'secrets.yaml'), 'token: synthetic\n', 'utf8');
    fs.writeFileSync(path.join(ws, '.git', 'HEAD'), 'ref: refs/heads/master\n', 'utf8');
    // 工作区内同名但非主目录的普通目录：不属受保护，仍应可见
    fs.mkdirSync(path.join(ws, '.docker'), { recursive: true });
    fs.writeFileSync(path.join(ws, '.docker', 'Dockerfile'), 'FROM scratch\n', 'utf8');

    const wb = createWorkbenchFsPort({ storage: fx.storage, policy: fx.policy });
    const tree = await wb.readTree({ sessionId: fx.sessionId, maxDepth: 3 });

    const flatten = (nodes: WorkbenchTreeNode[]): WorkbenchTreeNode[] =>
      nodes.flatMap((n) => [n, ...flatten(n.children)]);
    const all = flatten(tree);
    const names = all.map((n) => n.name);
    assert.equal(names.includes('.env'), false, '受保护文件不得出现在目录树中');
    assert.equal(names.includes('.npmrc'), false);
    assert.equal(names.includes('private.pem'), false);
    assert.equal(names.includes('secrets.yaml'), false);
    assert.equal(names.includes('.git'), false, '.git 内部不得暴露');
    assert.equal(names.includes('hello.ts'), true, '普通文件必须可见');
    assert.equal(names.includes('.docker'), true, '工作区同名非凭证目录不得被误伤隐藏');

    // 通用性质：树中任何节点都不得是受保护或 Vault 路径
    const protectedNodes = all.filter((n) => {
      const cls = classifyProtectedPath(n.path, fx.policy);
      return cls.isProtected || cls.isVault;
    });
    assert.deepEqual(protectedNodes.map((n) => n.path), []);

    // 受保护文件的直读仍然被拒（两条通道口径一致）
    await assert.rejects(
      () => wb.readFile({ sessionId: fx.sessionId, path: '.env' }),
      (err) => isCoreError(err) && err.code === 'APPROVAL_DENIED',
    );
  } finally {
    fx.close();
  }
});
