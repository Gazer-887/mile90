import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { disposeWin32HandleWorker } from '../../src/core/security/win32-handle-guard.js';
import { createTestHostRuntime } from '../../src/host/app-runtime.js';
import { createIsolatedTestContext } from '../core/test-helpers.js';

function fixture() {
  const localAppData = process.env.LOCALAPPDATA;
  const nativeTemp = process.platform === 'win32' && localAppData ? path.join(localAppData, 'Temp') : null;
  const testBase = nativeTemp && fs.existsSync(nativeTemp) ? nativeTemp : os.tmpdir();
  vi.stubEnv('TEMP', testBase);
  vi.stubEnv('TMP', testBase);
  const temp = createIsolatedTestContext('jsll-permission-grant-');
  const dirs = { ...temp, rootDir: fs.realpathSync.native(temp.rootDir),
    dataDir: fs.realpathSync.native(temp.dataDir), workspaceDir: fs.realpathSync.native(temp.workspaceDir) };
  // 测试根放在可读取每级父目录的真实路径下，单独注入高敏目录。
  vi.stubEnv('LOCALAPPDATA', path.join(dirs.rootDir, 'local-app-data'));
  const install = path.join(dirs.rootDir, 'install');
  const outside = path.join(dirs.rootDir, 'outside');
  const vault = path.join(dirs.rootDir, 'vault');
  for (const dir of [install, outside, vault]) fs.mkdirSync(dir);
  fs.writeFileSync(path.join(install, 'install.txt'), 'install');
  fs.writeFileSync(path.join(outside, 'sample.txt'), 'outside');
  fs.writeFileSync(path.join(dirs.workspaceDir, 'sample.txt'), 'inside');
  const runtime = createTestHostRuntime({
    kind: 'desktop', explicitDataDir: dirs.dataDir,
    protectedRoots: [install], vaultPaths: [vault],
  });
  function newTurn(sessionId: string, id: string) {
    return runtime.storage.createTurn({ id, sessionId, providerId: 'deepseek', modelId: 'deepseek-chat' });
  }
  function start(mode: 'ask' | 'full', projectId?: string) {
    const session = runtime.service.createSession({
      title: '审批测试', workspaceRoot: dirs.workspaceDir, permissionMode: mode, projectId,
    });
    const turn = newTurn(session.id, `${session.id}-first`);
    return { sessionId: session.id, turnId: turn.id, callId: 'initial' };
  }
  async function decision(sessionId: string, allow = true, grantScope?: 'once' | 'session') {
    const request = await vi.waitFor(() => {
      const pending = runtime.service.listPendingApprovals(sessionId);
      expect(pending).toHaveLength(1);
      return pending[0]!;
    });
    runtime.respondApproval({ sessionId, approvalId: request.id, decision: allow ? 'approved' : 'denied', grantScope });
    return request;
  }
  return { runtime, dirs, install, outside, vault, start, newTurn, decision, async close() {
    runtime.dispose();
    await disposeWin32HandleWorker();
    dirs.cleanup();
    vi.unstubAllEnvs();
  } };
}

test('普通命令审批按会话登记前缀，同目录的不同前缀可逐项撤销', async () => {
  const f = fixture();
  try {
    const ctx = f.start('ask');
    const gate = f.runtime.toolExecutor.gate;
    const run = (command: string, callId: string, cwd = '.') => gate.authorizeExec({
      ...ctx, command, callId, cwd, isCrossWorkspace: cwd === f.outside, summary: command, consequence: '测试审批',
    });

    const once = run('git status', 'once');
    await f.decision(ctx.sessionId, true, 'once');
    await expect(once).resolves.toMatchObject({ autoApproved: false });
    expect(f.runtime.listSessionGrants(ctx.sessionId)).toEqual([]);

    for (const [command, prefix] of [['git status', 'git'], ['npm test', 'npm test']]) {
      const approval = run(command!, `grant-${prefix}`);
      expect((await f.decision(ctx.sessionId, true, 'session')).commandGrant?.prefix).toBe(prefix);
      await expect(approval).resolves.toMatchObject({ autoApproved: false });
    }
    ctx.turnId = f.newTurn(ctx.sessionId, `${ctx.sessionId}-other-turn`).id;
    const grants = f.runtime.listSessionGrants(ctx.sessionId);
    expect(grants.map(({ access, commandPrefix }) => [access, commandPrefix])).toEqual([['exec', 'git'], ['exec', 'npm test']]);
    await expect(run('git diff', 'git-reuse')).resolves.toMatchObject({ autoApproved: true });

    const nested = path.join(f.dirs.workspaceDir, 'nested');
    fs.mkdirSync(nested);
    const differentDirectory = run('git status', 'different-directory', nested);
    await f.decision(ctx.sessionId, true, 'once');
    await expect(differentDirectory).resolves.toMatchObject({ autoApproved: false });

    const remaining = f.runtime.revokeSessionGrant({ sessionId: ctx.sessionId, root: grants[0]!.root, commandPrefix: 'git' });
    expect(remaining.map(({ commandPrefix }) => commandPrefix)).toEqual(['npm test']);
    const revoked = run('git status', 'revoked');
    await f.decision(ctx.sessionId, true, 'once');
    await expect(revoked).resolves.toMatchObject({ autoApproved: false });
    await expect(run('npm test', 'still-approved')).resolves.toMatchObject({ autoApproved: true });
  } finally {
    await f.close();
  }
});

test('极速模式读取安装目录与文件仍逐次审批，普通工作区内读取直通', async () => {
  const f = fixture();
  try {
    const ctx = f.start('full');
    const gate = f.runtime.toolExecutor.gate;
    const execute = f.runtime.toolExecutor.executeTool;
    await expect(execute('read_file', { path: 'sample.txt' }, ctx)).resolves.toBeDefined();
    expect(f.runtime.service.listPendingApprovals(ctx.sessionId)).toHaveLength(0);

    const listing = execute('list_dir', { path: f.install }, { ...ctx, callId: 'list' });
    const readCard = await f.decision(ctx.sessionId);
    expect(readCard).toMatchObject({ pathTier: 'L1', grantScopeRoot: null, fullModeBoundary: 'protected_path' });
    expect(readCard.consequence).toContain('极速模式只在当前工作区内自动放行');
    await expect(listing).resolves.toBeDefined();

    const file = execute('read_file', { path: path.join(f.install, 'install.txt') }, { ...ctx, callId: 'read' });
    expect((await f.decision(ctx.sessionId)).pathTier).toBe('L1');
    await expect(file).resolves.toBeDefined();
    expect(gate.grantSessionPath({ sessionId: ctx.sessionId, targetPath: f.install, access: 'ro', allowSensitiveTarget: true }).grant).toBeNull();

    const command = gate.authorizeExec({ ...ctx, callId: 'cross-command', cwd: f.outside, command: 'git status',
      isCrossWorkspace: true, summary: '执行 Git 状态查询', consequence: '在外部目录读取 Git 状态' });
    expect(await f.decision(ctx.sessionId)).toMatchObject({ pathTier: 'L2', fullModeBoundary: 'cross_workspace' });
    await expect(command).resolves.toMatchObject({ autoApproved: false });
  } finally {
    await f.close();
  }
});

test('一次卡片批准命令前缀，其他命令与目录仍需单独审批', async () => {
  const f = fixture();
  try {
    const ctx = f.start('ask');
    const { executeTool, gate } = f.runtime.toolExecutor;
    const exec = (command: string, cwd = '.', turnId = ctx.turnId) => gate.authorizeExec({
      ...ctx, callId: command, turnId, command, cwd, isCrossWorkspace: cwd !== '.',
      summary: command, consequence: '执行测试命令',
    });
    const request = (args: Record<string, string>, callId: string) => executeTool(
      'request_permission_grant', { ...args, reason: '验证授权范围' }, { ...ctx, callId },
    );
    expect(f.runtime.toolExecutor.getSchemas({ sessionId: ctx.sessionId }).map((schema) => schema.name))
      .toContain('request_permission_grant');

    const denied = request({ scope: 'command_prefix', prefix: 'npm test', duration: 'session' }, 'deny');
    expect((await f.decision(ctx.sessionId, false)).permissionGrant).toMatchObject({ scope: 'command_prefix', prefix: 'npm test' });
    await expect(denied).resolves.toMatchObject({ ok: false });
    const retry = f.newTurn(ctx.sessionId, `${ctx.sessionId}-retry`);
    const needsApproval = exec('npm test', '.', retry.id);
    expect((await f.decision(ctx.sessionId)).commandGrant).toEqual({ directory: null, prefix: 'npm test' });
    await expect(needsApproval).resolves.toMatchObject({ autoApproved: false });

    ctx.turnId = retry.id;
    const asked = request({ scope: 'command_prefix', prefix: 'npm test', duration: 'session' }, 'allow');
    await f.decision(ctx.sessionId);
    await expect(asked).resolves.toMatchObject({ granted: true });
    await expect(exec('npm test')).resolves.toMatchObject({ autoApproved: true });
    const subpackage = path.join(f.dirs.workspaceDir, 'package');
    fs.mkdirSync(subpackage);
    const nested = exec('npm test', subpackage);
    expect((await f.decision(ctx.sessionId)).action.cwd).toBe(subpackage);
    await expect(nested).resolves.toMatchObject({ autoApproved: false });
    const different = exec('npm run build');
    expect((await f.decision(ctx.sessionId)).commandGrant).toBeUndefined();
    await expect(different).resolves.toMatchObject({ autoApproved: false });

    const directory = request({ scope: 'directory_access', directory: f.outside, access: 'exec', duration: 'turn' }, 'directory');
    const directoryCard = await f.decision(ctx.sessionId);
    expect(directoryCard.permissionGrant).toMatchObject({ scope: 'directory_access', access: 'exec', duration: 'turn' });
    await expect(directory).resolves.toMatchObject({ granted: true });
    await expect(exec('git status', f.outside)).resolves.toMatchObject({ autoApproved: true });
    const later = f.newTurn(ctx.sessionId, `${ctx.sessionId}-later`);
    const external = exec('git status', f.outside, later.id);
    expect((await f.decision(ctx.sessionId)).commandGrant).toMatchObject({ directory: fs.realpathSync.native(f.outside), prefix: null });
    await expect(external).resolves.toMatchObject({ autoApproved: false });
  } finally {
    await f.close();
  }
});

test('会话模式和项目授权只在批准范围生效，受保护路径与 Vault 拒绝创建授权', async () => {
  const f = fixture();
  try {
    f.runtime.updateSettings({ strictExternalReadApproval: true });
    const project = f.runtime.storage.createProject({ name: '当前项目', rootPath: f.dirs.workspaceDir });
    const ctx = f.start('ask', project.id);
    const { executeTool, gate } = f.runtime.toolExecutor;
    const request = (args: Record<string, string>, callId: string) => executeTool(
      'request_permission_grant', { ...args, reason: '验证授权范围' }, { ...ctx, callId },
    );
    for (const pathTarget of [f.install, f.vault, f.runtime.layout.storageDir]) {
      const result = request({ scope: 'directory_access', directory: pathTarget, access: 'rw', duration: 'session' }, pathTarget);
      await expect(result).resolves.toMatchObject({ granted: false });
      expect(f.runtime.service.listPendingApprovals(ctx.sessionId)).toHaveLength(0);
    }

    const mode = request({ scope: 'session_permission_mode', duration: 'turn', mode: 'full' }, 'mode');
    expect((await f.decision(ctx.sessionId)).permissionGrant).toMatchObject({ mode: 'full', duration: 'turn' });
    await expect(mode).resolves.toMatchObject({ granted: true });
    const run = (turnId: string) => gate.authorizeExec({ ...ctx, turnId, callId: 'pwd', command: 'pwd', cwd: '.',
      isCrossWorkspace: false, summary: 'pwd', consequence: '执行测试命令' });
    await expect(run(ctx.turnId)).resolves.toMatchObject({ autoApproved: true });
    const anotherTurn = f.newTurn(ctx.sessionId, `${ctx.sessionId}-another`);
    const later = run(anotherTurn.id);
    await f.decision(ctx.sessionId);
    await expect(later).resolves.toMatchObject({ autoApproved: false });

    ctx.turnId = anotherTurn.id;
    const projectGrant = request({ scope: 'project_grant', directory: f.outside, access: 'rw', duration: 'project' }, 'project');
    expect((await f.decision(ctx.sessionId)).permissionGrant).toMatchObject({ scope: 'project_grant', duration: 'project' });
    await expect(projectGrant).resolves.toMatchObject({ granted: true });
    const sameProject = f.start('ask', project.id);
    const otherProject = f.start('ask');
    const target = path.join(f.outside, 'sample.txt');
    await expect(gate.authorizeRead({ ...sameProject, rawPath: target })).resolves.toMatchObject({ approvalOutcome: null });
    await expect(executeTool('write_file', { path: target, content: '项目获得授权后写入' }, { ...sameProject, callId: 'write' }))
      .resolves.toMatchObject({ ok: true });
    expect(fs.readFileSync(target, 'utf8')).toBe('项目获得授权后写入');
    const read = gate.authorizeRead({ ...otherProject, rawPath: target });
    expect((await f.decision(otherProject.sessionId)).pathTier).toBe('L2');
    await expect(read).resolves.toMatchObject({ approvalOutcome: { decision: { decision: 'approved' } } });

    const modeChange = executeTool('request_permission_grant', {
      scope: 'session_permission_mode', duration: 'session', mode: 'full', reason: '切换本会话的权限模式',
    }, { ...sameProject, callId: 'mode-session' });
    await f.decision(sameProject.sessionId);
    await expect(modeChange).resolves.toMatchObject({ granted: true });
    expect(f.runtime.storage.getSession(sameProject.sessionId)?.permissionMode).toBe('full');
    f.runtime.service.setPermissionMode(sameProject.sessionId, 'ask');
    const manualAgain = gate.authorizeExec({ ...sameProject, callId: 'mode-manually-reverted', command: 'pwd',
      cwd: '.', isCrossWorkspace: false, summary: '查询工作目录', consequence: '执行 pwd' });
    await f.decision(sameProject.sessionId);
    await expect(manualAgain).resolves.toMatchObject({ autoApproved: false });
  } finally {
    await f.close();
  }
});
