import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, test } from 'vitest';
import type { ApprovalPort } from '../../src/core/ports.js';
import { disposeWin32HandleWorker } from '../../src/core/security/index.js';
import { SessionService } from '../../src/core/session-service.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { BackgroundTaskManager } from '../../src/core/tools/background-tasks.js';
import { createToolExecutor } from '../../src/core/tools/index.js';
import { CoreError } from '../../src/core/errors.js';
import type { InspectAppSnapshot } from '../../src/core/tools/inspect-tools.js';
import type { ApprovalRequest } from '../../src/shared/contracts.js';
import { disabledToolNames, resolveToolCapabilityPrefs } from '../../src/shared/tool-capabilities.js';
import { MutableClock, createIsolatedTestContext } from '../core/test-helpers.js';

afterAll(() => {
  disposeWin32HandleWorker();
});

function approvingPort(clock: MutableClock, requests: ApprovalRequest[] = []): ApprovalPort {
  return {
    async requestApproval(req: ApprovalRequest) {
      requests.push(req);
      return {
        approvalId: req.id,
        sessionId: req.sessionId,
        actionDigest: req.action.actionDigest,
        decision: 'approved' as const,
        decidedByProcessId: 'proc_tools',
        reason: 'test-approve',
        decidedAt: clock.nowIso(),
      };
    },
  };
}

test('run_command(powershell)：UTF-16LE EncodedCommand 保留中文与引号且传播非零退出码', async () => {
  const ctx = createIsolatedTestContext('jsll-ps-cmd-');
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
      clock,
      processId: 'proc_ps',
      approvalPort: approvingPort(clock),
    });
    const session = service.createSession({
      title: 'PowerShell 测试',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'full',
    });
    const turn = storage.createTurn({
      id: 'turn_ps',
      sessionId: session.id,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    const exec = createToolExecutor({ service, clock });

    const cnDir = path.join(ctx.workspaceDir, '中文 目录');
    fs.mkdirSync(cnDir, { recursive: true });
    const marker = '你好 "九十里路" & PowerShell';

    // 1. PowerShell 脚本直传（无 args）：中文路径 + 双引号 + & 符号经 UTF-16LE EncodedCommand 完整保留
    const psScriptRes = (await exec.executeTool(
      'run_command',
      {
        shell: 'powershell',
        cwd: cnDir,
        command: `Write-Output '${marker}'; Write-Output (Get-Location).Path`,
      },
      { sessionId: session.id, turnId: turn.id, callId: 'call_ps_script' },
    )) as Record<string, unknown>;

    assert.equal(psScriptRes.ok, true, `PowerShell 执行失败：${JSON.stringify(psScriptRes)}`);
    assert.equal(psScriptRes.shell, 'powershell');
    assert.equal(psScriptRes.exitCode, 0);
    assert.ok(
      String(psScriptRes.stdout).includes(marker),
      `中文与引号必须完整保留，实际：${psScriptRes.stdout}`,
    );
    assert.ok(
      String(psScriptRes.stdout).includes('中文 目录'),
      `中文 cwd 必须完整保留，实际：${psScriptRes.stdout}`,
    );

    // 2. PowerShell + args 调用原生二进制并传播非零退出码
    const okNative = (await exec.executeTool(
      'run_command',
      {
        shell: 'powershell',
        cwd: cnDir,
        command: process.execPath,
        args: ['-e', 'console.log(process.argv[1]); console.log(process.cwd())', '中文参数 123'],
      },
      { sessionId: session.id, turnId: turn.id, callId: 'call_ps_native' },
    )) as Record<string, unknown>;
    assert.equal(okNative.ok, true);
    assert.ok(String(okNative.stdout).includes('中文参数 123'));
    assert.ok(String(okNative.stdout).includes('中文 目录'));

    const failRes = (await exec.executeTool(
      'run_command',
      {
        shell: 'powershell',
        command: process.execPath,
        args: ['-e', "process.stderr.write('ps-err'); process.exit(3)"],
      },
      { sessionId: session.id, turnId: turn.id, callId: 'call_ps_fail' },
    )) as Record<string, unknown>;
    assert.equal(failRes.ok, false);
    assert.equal(failRes.exitCode, 3);
    assert.ok(String(failRes.stderr).includes('ps-err'));

    // 3. PowerShell 脚本退出码与 stderr 传播
    const failPsScript = (await exec.executeTool(
      'run_command',
      {
        shell: 'powershell',
        command: "[Console]::Error.WriteLine('ps-script-err'); exit 4",
      },
      { sessionId: session.id, turnId: turn.id, callId: 'call_ps_script_fail' },
    )) as Record<string, unknown>;
    assert.equal(failPsScript.ok, false);
    assert.equal(failPsScript.exitCode, 4);
    assert.ok(String(failPsScript.stderr).includes('ps-script-err'));
  } finally {
    storage?.close();
    ctx.cleanup();
  }
});

test('run_command(background=true) + manage_task：list / status / send_input / kill / disposeAll 与只读拦截', async () => {
  const ctx = createIsolatedTestContext('jsll-bg-task-');
  const clock = new MutableClock();
  const backgroundTasks = new BackgroundTaskManager({ clock });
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
      clock,
      processId: 'proc_bg',
      approvalPort: approvingPort(clock),
    });
    const session = service.createSession({
      title: '后台任务测试',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'full',
    });
    const turn = storage.createTurn({
      id: 'turn_bg',
      sessionId: session.id,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    const exec = createToolExecutor({ service, clock, backgroundTasks });

    // 启动一个交互式常驻 Node 子进程：回显 stdin 到 stdout，并写一条 stderr
    const workerFile = path.join(ctx.workspaceDir, 'bg-worker.mjs');
    fs.writeFileSync(
      workerFile,
      [
        'process.stderr.write("boot-err\\n");',
        'process.stdout.write("ready\\n");',
        'process.stdin.setEncoding("utf8");',
        'process.stdin.on("data", (d) => {',
        '  process.stdout.write("echo:" + d);',
        '  if (d.includes("quit")) process.exit(0);',
        '});',
      ].join('\n'),
      'utf8',
    );

    const startRes = (await exec.executeTool(
      'run_command',
      { command: process.execPath, args: [workerFile], background: true },
      { sessionId: session.id, turnId: turn.id, callId: 'call_bg_start' },
    )) as Record<string, unknown>;
    assert.equal(startRes.ok, true);
    assert.equal(startRes.background, true);
    assert.equal(startRes.status, 'running');
    assert.equal(typeof startRes.taskId, 'string');
    assert.equal(typeof startRes.pid, 'number');
    const taskId = String(startRes.taskId);

    // 等待子进程打印 ready
    for (let i = 0; i < 40; i += 1) {
      const st = backgroundTasks.getStatus(taskId);
      if (st.stdoutTail.includes('ready')) break;
      await new Promise((r) => setTimeout(r, 50));
    }

    const listRes = (await exec.executeTool(
      'manage_task',
      { action: 'list' },
      { sessionId: session.id, turnId: turn.id, callId: 'call_bg_list' },
    )) as Record<string, unknown>;
    assert.equal(listRes.ok, true);
    assert.equal(listRes.runningCount, 1);
    assert.equal((listRes.tasks as Array<{ taskId: string }>)[0]?.taskId, taskId);

    const sendRes = (await exec.executeTool(
      'manage_task',
      { action: 'send_input', taskId, input: 'hello-bg\n' },
      { sessionId: session.id, turnId: turn.id, callId: 'call_bg_input' },
    )) as Record<string, unknown>;
    assert.equal(sendRes.ok, true);
    assert.equal(sendRes.taskId, taskId);

    let statusRes: Record<string, unknown> = {};
    for (let i = 0; i < 40; i += 1) {
      statusRes = (await exec.executeTool(
        'manage_task',
        { action: 'status', taskId, tailLines: 10 },
        { sessionId: session.id, turnId: turn.id, callId: 'call_bg_status' },
      )) as Record<string, unknown>;
      const taskObj = statusRes.task as Record<string, unknown>;
      if (String(taskObj.stdoutTail).includes('echo:hello-bg')) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    const taskDetail = statusRes.task as Record<string, unknown>;
    assert.ok(String(taskDetail.stdoutTail).includes('echo:hello-bg'));
    assert.ok(String(taskDetail.stderrTail).includes('boot-err'));

    // readOnly 模式下 list/status 允许，但 send_input / kill 必须被拒
    storage.setPermissionMode(session.id, 'readOnly');
    const roList = (await exec.executeTool(
      'manage_task',
      { action: 'list' },
      { sessionId: session.id, turnId: turn.id, callId: 'call_bg_ro_list' },
    )) as Record<string, unknown>;
    assert.equal(roList.ok, true);

    await assert.rejects(
      () =>
        exec.executeTool(
          'manage_task',
          { action: 'kill', taskId },
          { sessionId: session.id, turnId: turn.id, callId: 'call_bg_ro_kill' },
        ),
      (err) => (err as { code?: string }).code === 'APPROVAL_DENIED',
    );
    assert.equal(backgroundTasks.getStatus(taskId).status, 'running', 'readOnly 拦截后任务仍运行');

    // 切回 full，kill 成功终止任务
    storage.setPermissionMode(session.id, 'full');
    const killRes = (await exec.executeTool(
      'manage_task',
      { action: 'kill', taskId },
      { sessionId: session.id, turnId: turn.id, callId: 'call_bg_kill' },
    )) as Record<string, unknown>;
    assert.equal(killRes.ok, true);
    assert.equal((killRes.task as Record<string, unknown>).status, 'killed');
    assert.equal(backgroundTasks.runningCount(), 0);

    // 再起一个后台任务测试 disposeAll() 回收
    const start2 = (await exec.executeTool(
      'run_command',
      { command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], background: true },
      { sessionId: session.id, turnId: turn.id, callId: 'call_bg_start2' },
    )) as Record<string, unknown>;
    assert.equal(backgroundTasks.runningCount(), 1);
    backgroundTasks.disposeAll();
    assert.equal(backgroundTasks.runningCount(), 0);
    assert.equal(backgroundTasks.getStatus(String(start2.taskId)).status, 'killed');
  } finally {
    backgroundTasks.disposeAll();
    storage?.close();
    ctx.cleanup();
  }
});

test('inspect_app：兜底空快照、自定义快照强制脱敏绝不泄密，且受工具能力白名单控制', async () => {
  const ctx = createIsolatedTestContext('jsll-inspect-');
  const clock = new MutableClock();
  const backgroundTasks = new BackgroundTaskManager({ clock });
  let storage: SqliteStorage | null = null;
  try {
    const extraDir = path.join(ctx.rootDir, 'extra-docs');
    fs.mkdirSync(extraDir, { recursive: true });
    storage = new SqliteStorage({
      dataDir: ctx.dataDir,
      workspaceRoots: [ctx.workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const service = new SessionService({
      storage,
      clock,
      processId: 'proc_inspect',
      approvalPort: approvingPort(clock),
    });
    const session = service.createSession({
      title: '内视测试',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'full',
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    const turn = storage.createTurn({
      id: 'turn_inspect',
      sessionId: session.id,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });

    // 1. 不传 inspectApp 时用默认内置快照兜底
    const defaultExec = createToolExecutor({
      service,
      policy: { storageDir: ctx.dataDir, dbPath: storage.getStorageMeta().dbPath, extraRoots: [extraDir] },
      clock,
      backgroundTasks,
    });
    const defaultRes = (await defaultExec.executeTool(
      'inspect_app',
      {},
      { sessionId: session.id, turnId: turn.id, callId: 'call_ins_default' },
    )) as Record<string, unknown>;
    assert.equal(defaultRes.ok, true);
    assert.equal(defaultRes.sessionId, session.id);
    assert.deepEqual(defaultRes.modes, { permissionMode: 'full', workMode: 'chat' });
    assert.deepEqual(defaultRes.model, {
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
      contextWindowTokens: null,
      usedTokens: null,
      utilizationRatio: null,
    });
    const toolsInfo = defaultRes.tools as { enabled: string[]; disabled: Array<{ name: string; reason: string }> };
    assert.ok(toolsInfo.enabled.includes('inspect_app'));
    assert.ok(toolsInfo.enabled.includes('manage_task'));
    assert.ok(toolsInfo.disabled.some((d) => d.name === 'browser_navigate'));
    const wsInfo = defaultRes.workspace as { workspaceRoot: string; extraRoots: string[] };
    assert.equal(wsInfo.extraRoots.length, 1);

    // 2. 注入自定义 inspectApp 且混入密钥与嵌套 token 字段时：密钥字段/模式必须被剥离或脱敏，非密钥计数保留
    const fakeSecret = 'sk' + '-inspectsecret1234567890';
    const customExec = createToolExecutor({
      service,
      clock,
      backgroundTasks,
      omitTools: () => disabledToolNames(resolveToolCapabilityPrefs({ command: false })),
      inspectApp: (): InspectAppSnapshot =>
        ({
          appVersion: '0.1.0-test',
          sessionId: session.id,
          model: {
            providerId: 'deepseek',
            modelId: 'deepseek-chat',
            contextWindowTokens: 64000,
            usedTokens: 12000,
            utilizationRatio: 0.1875,
          },
          modes: { permissionMode: 'full', workMode: 'chat' },
          tools: { enabled: [], disabled: [] },
          workspace: { workspaceRoot: ctx.workspaceDir, extraRoots: [extraDir] },
          backgroundTasks: {
            runningCount: 1,
            totalCount: 1,
            tasks: [
              {
                taskId: 'task_leak',
                command: `DEEPSEEK_API_KEY=${fakeSecret} node app.js postgres://demo:fake-url-value@db.invalid/report`,
                shell: 'cmd',
                status: 'running',
                pid: 1234,
              },
            ],
          },
          team: null,
          apiKey: fakeSecret,
        }) as unknown as InspectAppSnapshot,
    });

    const customRes = (await customExec.executeTool(
      'inspect_app',
      {},
      { sessionId: session.id, turnId: turn.id, callId: 'call_ins_custom' },
    )) as Record<string, unknown>;
    const serialized = JSON.stringify(customRes);
    assert.equal(serialized.includes(fakeSecret), false, 'inspect_app 严禁泄露任何密钥');
    assert.ok(serialized.includes('db.invalid/report'));
    assert.ok(!serialized.includes('fake-url-value'));
    assert.equal('apiKey' in customRes, false, '密钥属性键名必须被剥除');
    assert.equal((customRes.model as Record<string, unknown>).contextWindowTokens, 64000);
    assert.equal((customRes.model as Record<string, unknown>).usedTokens, 12000);

    // 3. command 能力关闭时，run_command 与 manage_task 一并被禁；read 能力关闭时 inspect_app 被禁
    const cmdBlocked = (await customExec.executeTool(
      'manage_task',
      { action: 'list' },
      { sessionId: session.id, turnId: turn.id, callId: 'call_cmd_off' },
    )) as Record<string, unknown>;
    assert.equal(cmdBlocked.ok, false);
    assert.equal(cmdBlocked.code, 'UNSUPPORTED');

    const readOffExec = createToolExecutor({
      service,
      clock,
      omitTools: () => disabledToolNames(resolveToolCapabilityPrefs({ read: false })),
    });
    const inspectBlocked = (await readOffExec.executeTool(
      'inspect_app',
      {},
      { sessionId: session.id, turnId: turn.id, callId: 'call_read_off' },
    )) as Record<string, unknown>;
    assert.equal(inspectBlocked.ok, false);
    assert.equal(inspectBlocked.code, 'UNSUPPORTED');
  } finally {
    backgroundTasks.disposeAll();
    storage?.close();
    ctx.cleanup();
  }
});

test('inspect_app 正常嵌套文本与抛错分支均脱敏连接串口令、Pwd= 和敏感键，保留诊断与 CoreError 契约', async () => {
  const ctx = createIsolatedTestContext('jsll-inspect-err-');
  const clock = new MutableClock();
  const backgroundTasks = new BackgroundTaskManager({ clock });
  let storage: SqliteStorage | null = null;
  try {
    storage = new SqliteStorage({ dataDir: ctx.dataDir, workspaceRoots: [ctx.workspaceDir], requireTestMarker: true, clock });
    const service = new SessionService({ storage, clock, processId: 'proc_inspect_err', approvalPort: approvingPort(clock) });
    const session = service.createSession({ title: '内视脱敏', workspaceRoot: ctx.workspaceDir, permissionMode: 'full' });
    const turn = storage.createTurn({ id: 'turn_inspect_err', sessionId: session.id, providerId: null, modelId: null });
    const callCtx = { sessionId: session.id, turnId: turn.id, callId: 'call_inspect_err' };

    const normalExec = createToolExecutor({
      service, clock, backgroundTasks,
      inspectApp: () => ({
        appVersion: '1.0.0', sessionId: session.id,
        tools: { enabled: [], disabled: [] },
        backgroundTasks: { runningCount: 0, totalCount: 0, tasks: [] },
        plugins: {
          pluginsDir: '/plugins', totalCount: 1, enabledCount: 1, revokedCount: 0,
          items: [{ id: 'p1', name: 'p1', version: '1', kind: 'bundle', scope: 'global', enabled: true,
            trustState: 'trusted', loadError: 'mysql://root:{{PASSWORD_fv8tkc5h}}@mysql.invalid/db failed; Pwd={{SECRET_8cv7zzt5}};', provides: [], slots: [] }],
        },
      }) as unknown as InspectAppSnapshot,
    });
    const normal = JSON.stringify(await normalExec.executeTool('inspect_app', { section: 'plugins' }, callCtx));
    assert.ok(normal.includes('"ok":true'));
    assert.ok(!normal.includes('{{PASSWORD_fv8tkc5h}}'));
    assert.ok(!normal.includes('{{SECRET_8cv7zzt5}}'));
    assert.ok(normal.includes('mysql.invalid'));

    const plainExec = createToolExecutor({
      service, clock, backgroundTasks,
      inspectApp: () => { throw new Error('connect postgres://demo:ConnPw987654@db.invalid/report failed; Data Source=x;Password=SemiPw777;'); },
    });
    const plainRes = await plainExec.executeTool('inspect_app', {}, { ...callCtx, callId: 'call_inspect_err_2' });
    const plainText = JSON.stringify(plainRes);
    assert.equal((plainRes as Record<string, unknown>).ok, false);
    assert.ok(!plainText.includes('ConnPw987654'));
    assert.ok(!plainText.includes('SemiPw777'));
    assert.ok(plainText.includes('db.invalid/report'));

    const coreExec = createToolExecutor({
      service, clock, backgroundTasks,
      inspectApp: () => {
        throw new CoreError('INTERNAL_ERROR', 'pg postgres://u:{{PASSWORD_jpgn5fxs}}@h.invalid:5432/db down', {
          recoverable: true, detail: 'Server=h.invalid;Password={{SECRET_vyz3znex}};', cause: new Error('raw password={{PASSWORD_kdtm5wvs}}'),
        });
      },
    });
    const coreRes = await coreExec.executeTool('inspect_app', { section: 'model' }, { ...callCtx, callId: 'call_inspect_err_3' }) as Record<string, unknown>;
    const coreText = JSON.stringify(coreRes);
    assert.equal(coreRes.ok, false);
    assert.equal(coreRes.code, 'INTERNAL_ERROR');
    assert.equal(coreRes.recoverable, true);
    assert.ok(!coreText.includes('{{PASSWORD_jpgn5fxs}}'));
    assert.ok(!coreText.includes('{{SECRET_vyz3znex}}'));
    assert.ok(!coreText.includes('{{PASSWORD_kdtm5wvs}}'));
    assert.ok(String(coreRes.message).includes('h.invalid'));
  } finally {
    backgroundTasks.disposeAll();
    storage?.close();
    ctx.cleanup();
  }
});
