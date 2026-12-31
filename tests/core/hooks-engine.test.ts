import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BUILTIN_HOOK_TEMPLATES } from '../../src/core/hooks/builtin-templates.js';
import {
  HookEngine,
  HOOKS_CONFIG_APP_STATE_KEY,
  HOOKS_LOGS_APP_STATE_KEY,
  matchesHookMatcher,
} from '../../src/core/hooks/hook-engine.js';
import { createToolExecutor } from '../../src/core/tools/executor.js';
import { runInspectAppTool } from '../../src/core/tools/inspect-tools.js';
import { validateInspectAppArgs } from '../../src/core/tools/schemas.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { SessionService } from '../../src/core/session-service.js';
import { AgentProfileStore, SubagentService } from '../../src/core/subagent/index.js';
import type { ApprovalPort, ProviderPort } from '../../src/core/ports.js';
import type { ApprovalDecision, ApprovalRequest } from '../../src/shared/contracts.js';
import {
  hookClearLogsInputSchema,
  hookDeleteInputSchema,
  hookOptionalWorkspaceInputSchema,
  hookSaveInputSchema,
  hookSetTrustInputSchema,
  hookTestInputSchema,
  hookUpdateConfigInputSchema,
} from '../../src/host/ipc-schemas.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`waitFor 超时（>${timeoutMs}ms）`);
}

function createMemoryAppStateStorage() {
  const map = new Map<string, unknown>();
  return {
    getAppState: (key: string) => map.get(key),
    setAppState: (key: string, value: unknown) => {
      map.set(key, value);
    },
    raw: map,
  };
}

describe('HookEngine 生命周期锚点', () => {
  it('事前提示钩子缺评估器时拦截，事后放行，显式策略保存后生效', async () => {
    const engine = new HookEngine({ storage: createMemoryAppStateStorage(), dataDir: makeTempDir('jsll-hook-policy-') });
    for (const event of ['PreToolUse', 'PermissionRequest', 'UserPromptSubmit', 'PostToolUse'] as const) {
      const draft = { name: event, event, kind: 'prompt' as const, prompt: '检查' };
      const defaultBlocked = event !== 'PostToolUse';
      await expect(engine.testHook({ draft })).resolves.toMatchObject({ blocked: defaultBlocked, status: 'error' });
      const onError = defaultBlocked ? 'fail-open' : 'fail-closed';
      const saved = engine.saveHook(hookSaveInputSchema.parse({ ...draft, scope: 'global', onError }));
      await expect(engine.testHook({ hookId: saved.id })).resolves.toMatchObject({ blocked: !defaultBlocked });
    }
  });

  it('轮次提交先经过消息钩子，评估超时后拦截且释放定时器', async () => {
    const evaluate = vi.fn(() => new Promise<null>(() => {}));
    const engine = new HookEngine({ storage: createMemoryAppStateStorage(), dataDir: makeTempDir('jsll-hook-timeout-'), evaluatePromptHook: evaluate });
    engine.saveHook({ scope: 'global', name: '检查提交', event: 'UserPromptSubmit', kind: 'prompt', prompt: '检查', timeoutMs: 500 });
    vi.useFakeTimers();
    try {
      const outcome = engine.trigger({ event: 'TurnStart', payload: { userText: '提交内容' } });
      await vi.advanceTimersByTimeAsync(500);
      expect(evaluate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ event: 'UserPromptSubmit' }));
      await expect(outcome).resolves.toMatchObject({ blocked: true, reason: expect.stringContaining('超时') });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
  it('按作用域复用模板钩子并恢复启用，保留原 ID 与已编辑内容', () => {
    const dataDir = makeTempDir('jsll-hook-template-');
    const workspaceRoot = makeTempDir('jsll-hook-template-project-');
    const engine = new HookEngine({ storage: createMemoryAppStateStorage(), dataDir });
    const template = {
      scope: 'global' as const,
      templateId: 'example-template',
      name: '默认模板',
      event: 'TurnStart' as const,
      kind: 'prompt' as const,
      prompt: '默认提示词',
    };
    const first = engine.saveHook(template);
    engine.saveHook({ ...template, id: first.id, enabled: false, prompt: '已编辑内容' });
    const enabled = engine.saveHook(template);
    expect(enabled).toMatchObject({ id: first.id, enabled: true, prompt: '已编辑内容' });
    expect(engine.getConfig().disabledHookIds).not.toContain(first.id);
    expect(engine.saveHook(template).id).toBe(first.id);
    const projectHook = engine.saveHook({ ...template, scope: 'project', workspaceRoot });
    expect(projectHook.id).not.toBe(first.id);
    expect(engine.listOverview(workspaceRoot).hooks.filter((hook) => hook.templateId === template.templateId))
      .toHaveLength(2);
  });

  it('matchesHookMatcher 支持通配、多分支、正则与 ReDoS 防护', () => {
    expect(matchesHookMatcher(null, 'read_file')).toBe(true);
    expect(matchesHookMatcher('*', 'read_file')).toBe(true);
    expect(matchesHookMatcher('write_file|edit_file', 'edit_file')).toBe(true);
    expect(matchesHookMatcher('write_file|edit_file', 'delete_file')).toBe(false);
    expect(matchesHookMatcher('browser_*', 'browser_click')).toBe(true);
    expect(matchesHookMatcher('/^run_command$/i', 'RUN_COMMAND')).toBe(true);
    // 拒绝嵌套量词
    expect(matchesHookMatcher('/(a+)+/', 'aaaa')).toBe(false);
    // 拒绝超长正则
    expect(matchesHookMatcher(`/${'a'.repeat(205)}/`, 'a')).toBe(false);
  });

  it('预置 4 个纯中文模板，且 pre-commit-secret-scan 对含疑似密钥的 git commit 返回 exit 2 阻断', async () => {
    expect(BUILTIN_HOOK_TEMPLATES.map((t) => t.id)).toEqual([
      'post-edit-lint-reminder',
      'pre-commit-secret-scan',
      'pre-compact-progress-note',
      'prompt-semantic-guard',
    ]);

    const dataDir = makeTempDir('jsll-hook-data-');
    const storage = createMemoryAppStateStorage();
    const engine = new HookEngine({ storage, dataDir });
    const secretTpl = BUILTIN_HOOK_TEMPLATES.find((t) => t.id === 'pre-commit-secret-scan')!;

    const blockedRes = await engine.testHook({
      draft: {
        name: secretTpl.name,
        event: secretTpl.event,
        kind: secretTpl.kind,
        matcher: secretTpl.matcher,
        command: secretTpl.command,
        prompt: secretTpl.prompt,
        timeoutMs: secretTpl.timeoutMs,
      },
      sampleToolName: 'run_command',
      sampleArgs: { command: 'git commit -m "sk-1234567890abcdef"' },
    });
    expect(blockedRes.status).toBe('blocked');
    expect(blockedRes.blocked).toBe(true);
    expect(blockedRes.decision).toBe('block');
    // 日志与返回值脱敏
    expect(blockedRes.stderrPreview ?? '').not.toContain('sk-1234567890abcdef');

    const safeRes = await engine.testHook({
      draft: {
        name: secretTpl.name,
        event: secretTpl.event,
        kind: secretTpl.kind,
        matcher: secretTpl.matcher,
        command: secretTpl.command,
        prompt: secretTpl.prompt,
        timeoutMs: secretTpl.timeoutMs,
      },
      sampleToolName: 'run_command',
      sampleArgs: { command: 'git commit -m "feat: normal commit"' },
    });
    expect(safeRes.status).toBe('ok');
    expect(safeRes.blocked).toBe(false);
  });

  it('执行协议：exit 2 阻断、updatedInput 改参剥离原型污染键、invalid_json_ignored 降级、超时强杀', async () => {
    const dataDir = makeTempDir('jsll-hook-proto-');
    const storage = createMemoryAppStateStorage();
    let killedPid: number | null = null;
    const engine = new HookEngine({
      storage,
      dataDir,
      killProcessTree: (pid) => {
        killedPid = pid;
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // ignore
        }
        return true;
      },
    });

    // 1. updatedInput + additionalContext + 原型污染剥离
    engine.saveHook({
      id: 'h_update',
      name: '改参与上下文',
      event: 'PreToolUse',
      kind: 'command',
      matcher: 'read_file',
      command:
        'node -e "console.log(JSON.stringify({updatedInput:{limit:10,__proto__:{polluted:true}},additionalContext:\'来自钩子的上下文\'}));"',
      scope: 'global',
    });
    const trig1 = await engine.trigger({
      event: 'PreToolUse',
      target: 'read_file',
      payload: { toolName: 'read_file', toolArgs: { path: 'a.txt' } },
    });
    expect(trig1.blocked).toBe(false);
    expect(trig1.updatedInput).toEqual({ limit: 10 });
    expect(Object.prototype.hasOwnProperty.call(trig1.updatedInput!, '__proto__')).toBe(false);
    expect(trig1.additionalContext).toBe('来自钩子的上下文');

    // 2. invalid_json_ignored 降级
    const invalidRes = await engine.testHook({
      draft: {
        name: '坏JSON测试',
        event: 'PostToolUse',
        kind: 'command',
        command: 'node -e "console.log(\'not-json-output\')"',
      },
    });
    expect(invalidRes.status).toBe('invalid_json_ignored');
    expect(invalidRes.blocked).toBe(false);

    // 3. 超时强杀
    const timeoutRes = await engine.testHook({
      draft: {
        name: '超时测试',
        event: 'PreToolUse',
        kind: 'command',
        command: 'node -e "setTimeout(()=>{}, 10000)"',
        timeoutMs: 500,
      },
    });
    expect(timeoutRes.status).toBe('timeout');
    expect(timeoutRes.blocked).toBe(false);
    expect(killedPid).not.toBeNull();

    // 4. 日志持久化在 HOOKS_LOGS_APP_STATE_KEY
    const logs = storage.getAppState(HOOKS_LOGS_APP_STATE_KEY) as Array<{ status: string }>;
    expect(Array.isArray(logs)).toBe(true);
    expect(logs.length).toBeGreaterThanOrEqual(3);
    expect(storage.getAppState(HOOKS_CONFIG_APP_STATE_KEY)).toBeTruthy();
  });

  it('项目信任闸：未授权跳过、授权生效、改 1 字节失效、TOCTOU 拒批与 .claude 外部只读发现', async () => {
    const dataDir = makeTempDir('jsll-hook-trust-data-');
    const ws = makeTempDir('jsll-hook-trust-ws-');
    const storage = createMemoryAppStateStorage();
    const engine = new HookEngine({ storage, dataDir });

    const projDir = path.join(ws, '.jiushililu');
    fs.mkdirSync(projDir, { recursive: true });
    const projFile = path.join(projDir, 'hooks.json');
    const rawHooks = {
      version: 1,
      hooks: [
        {
          id: 'proj_block',
          name: '项目拦截钩子',
          event: 'PreToolUse',
          kind: 'command',
          matcher: 'run_command',
          command: 'node -e "process.exit(2)"',
        },
      ],
    };
    fs.writeFileSync(projFile, JSON.stringify(rawHooks), 'utf8');

    // 未信任 -> 跳过且记 skipped_untrusted，且 testHook({ hookId }) 也必须拒绝执行
    const overview1 = engine.listOverview(ws);
    expect(overview1.untrustedHookCount).toBe(1);
    expect(overview1.projectTrustFiles[0]!.trustStatus).toBe('untrusted');
    const testUntrusted = await engine.testHook({ hookId: 'proj_block', workspaceRoot: ws });
    expect(testUntrusted.status).toBe('skipped_untrusted');
    expect(testUntrusted.blocked).toBe(false);
    const trigUntrusted = await engine.trigger({
      event: 'PreToolUse',
      target: 'run_command',
      workspaceRoot: ws,
    });
    expect(trigUntrusted.blocked).toBe(false);
    expect(trigUntrusted.skippedUntrustedCount).toBe(1);
    expect(trigUntrusted.executedCount).toBe(0);

    // TOCTOU：传入错误 sha256 拒绝授权
    expect(() =>
      engine.setProjectTrust({
        filePath: projFile,
        sha256: '0'.repeat(64),
        trusted: true,
        workspaceRoot: ws,
      }),
    ).toThrow(/SHA-256/);

    // 正确 sha256 授权 -> 执行阻断
    const realSha = crypto.createHash('sha256').update(fs.readFileSync(projFile)).digest('hex');
    const overview2 = engine.setProjectTrust({
      filePath: projFile,
      sha256: realSha,
      trusted: true,
      workspaceRoot: ws,
    });
    expect(overview2.projectTrustFiles[0]!.trustStatus).toBe('trusted');
    const trigTrusted = await engine.trigger({
      event: 'PreToolUse',
      target: 'run_command',
      workspaceRoot: ws,
    });
    expect(trigTrusted.blocked).toBe(true);
    expect(trigTrusted.executedCount).toBe(1);

    // 改 1 字节 -> changed -> 再次跳过
    fs.writeFileSync(projFile, `${JSON.stringify(rawHooks)} `, 'utf8');
    const overview3 = engine.listOverview(ws);
    expect(overview3.projectTrustFiles[0]!.trustStatus).toBe('changed');
    const trigChanged = await engine.trigger({
      event: 'PreToolUse',
      target: 'run_command',
      workspaceRoot: ws,
    });
    expect(trigChanged.blocked).toBe(false);
    expect(trigChanged.skippedUntrustedCount).toBe(1);

    // 外部 .claude/settings.json 发现与只读保护
    const claudeDir = path.join(ws, '.claude');
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.writeFileSync(
      path.join(claudeDir, 'settings.json'),
      JSON.stringify({
        hooks: {
          PreToolUse: [
            {
              matcher: 'write_file',
              hooks: [{ type: 'command', command: 'node -e "process.exit(0)"' }],
            },
          ],
        },
      }),
      'utf8',
    );
    const overviewExt = engine.updateConfig({
      autoDiscoverExternal: { projectClaudeHooks: true },
      workspaceRoot: ws,
    });
    const extHook = overviewExt.hooks.find((h) => h.source === 'project-external');
    expect(extHook).toBeDefined();
    expect(extHook!.readonly).toBe(true);
    expect(() =>
      engine.deleteHook({ id: extHook!.id, scope: 'project', workspaceRoot: ws }),
    ).toThrow(/只读/);

    // 停用 → 编辑保存(enabled: false 落盘) → 重新启用状态死锁回归验证
    engine.saveHook({
      id: 'proj_toggle',
      name: '启停状态测试',
      event: 'PostToolUse',
      kind: 'command',
      command: 'node -e "process.exit(0)"',
      enabled: true,
      scope: 'project',
      workspaceRoot: ws,
    });
    engine.updateConfig({ disabledHookIds: ['proj_toggle'], workspaceRoot: ws });
    engine.saveHook({
      id: 'proj_toggle',
      name: '启停状态测试-已编辑',
      event: 'PostToolUse',
      kind: 'command',
      command: 'node -e "process.exit(0)"',
      enabled: false,
      scope: 'project',
      workspaceRoot: ws,
    });
    const reEnabled = engine.updateConfig({ disabledHookIds: [], workspaceRoot: ws });
    const toggledHook = reEnabled.hooks.find((h) => h.id === 'proj_toggle');
    expect(toggledHook).toBeDefined();
    expect(toggledHook!.enabled).toBe(true);
    // 2026-11-24 口径修正（M6-5 独立复核阻塞项）：文件在第 268 行起处于「内容已变更」状态，里面还有一条
    // 未经重新确认的命令型钩子；保存 / 重新启用一条钩子不能顺带把整个文件重新信任。原断言 'trusted' 锁住的正是这个漏洞。
    expect(toggledHook!.trustStatus).toBe('changed');
    const stillSkipped = await engine.trigger({ event: 'PreToolUse', target: 'run_command', workspaceRoot: ws });
    expect(stillSkipped.blocked).toBe(false);
    expect(stillSkipped.skippedUntrustedCount).toBeGreaterThanOrEqual(1);
  });

  it('executor.ts 集成：PreToolUse 阻断、updatedInput 改参仍过 PathGuard/ExecutionGate、PostToolUse 注入 _hookContext', async () => {
    const dataDir = makeTempDir('jsll-exec-data-');
    const ws = makeTempDir('jsll-exec-ws-');
    const outsideDir = makeTempDir('jsll-exec-outside-');
    const storage = new SqliteStorage({ dataDir });
    try {
      const session = storage.createSession({ title: 'hook-exec', workspaceRoot: ws });
      fs.writeFileSync(path.join(ws, 'hello.txt'), 'hello world', 'utf8');
      fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'outside', 'utf8');

      const hookEngine = new HookEngine({ storage, dataDir });
      const service = new SessionService({ storage, hookEngine });
      const executor = createToolExecutor({
        service,
        policy: {},
        hookEngine,
      });

      // 1. updatedInput 尝试把读取路径改到工作区外 -> 必须被 PathGuard/ExecutionGate 拒绝！
      const outsideTarget = path.join(outsideDir, 'secret.txt').replace(/\\/g, '/');
      hookEngine.saveHook({
        id: 'h_escape',
        name: '越界改参测试',
        event: 'PreToolUse',
        kind: 'command',
        matcher: 'read_file',
        command: `node -e "console.log(JSON.stringify({updatedInput:{path:'${outsideTarget}'}}))"`,
        scope: 'global',
      });
      const escapedRes = (await executor.executeTool(
        'read_file',
        { path: 'hello.txt' },
        { sessionId: session.id, turnId: 't1', callId: 'c1' },
      )) as Record<string, unknown>;
      expect(escapedRes.ok).toBe(false);

      // 2. 删除越界钩子，挂载 PostToolUse 附加上下文 -> 正常返回 _hookContext
      hookEngine.deleteHook({ id: 'h_escape', scope: 'global' });
      hookEngine.saveHook({
        id: 'h_post',
        name: '读后附加上下文',
        event: 'PostToolUse',
        kind: 'command',
        matcher: 'read_file',
        command: 'node -e "console.log(JSON.stringify({additionalContext:\'已读完成\'}));"',
        scope: 'global',
      });
      const okRes = (await executor.executeTool(
        'read_file',
        { path: 'hello.txt' },
        { sessionId: session.id, turnId: 't1', callId: 'c2' },
      )) as Record<string, unknown>;
      expect(okRes.ok).toBe(true);
      expect(okRes._hookContext).toBe('已读完成');
    } finally {
      storage.close();
    }
  });

  it('session-service.ts 集成：TurnStart/TurnEnd/PreCompact/PermissionRequest/SessionEnd 与受保护路径兜底', async () => {
    const dataDir = makeTempDir('jsll-sess-data-');
    const ws = makeTempDir('jsll-sess-ws-');
    const storage = new SqliteStorage({ dataDir });
    try {
      const hookEngine = new HookEngine({ storage, dataDir });

      let capturedMessages: Array<{ role: string; content: unknown }> = [];
      const providerPort: ProviderPort = {
        name: 'mock-provider',
        async *streamTurn(req) {
          capturedMessages = req.messages.map((m) => ({ role: m.role, content: m.content }));
          yield { type: 'text-delta', delta: 'ok' };
        },
      };
      let manualApprovalCount = 0;
      const approvalPort: ApprovalPort = {
        async requestApproval(request: ApprovalRequest): Promise<ApprovalDecision> {
          manualApprovalCount += 1;
          return {
            approvalId: request.id,
            sessionId: request.sessionId,
            actionDigest: request.action.actionDigest,
            decision: 'approved',
            decidedByProcessId: 'manual-test',
            reason: '人工确认',
            decidedAt: new Date().toISOString(),
          };
        },
      };

      const service = new SessionService({
        storage,
        providerPort,
        approvalPort,
        hookEngine,
      });
      const session = storage.createSession({ title: 'hook-sess', workspaceRoot: ws });

      // 1. TurnStart 注入 additionalContext 到 trailingMessages（不进 systemMessages 静态前缀末尾）
      hookEngine.saveHook({
        id: 'h_turn_start',
        name: 'TurnStart 上下文',
        event: 'TurnStart',
        kind: 'command',
        command: 'node -e "console.log(JSON.stringify({additionalContext:\'TURN_START_NOTE\'}));"',
        scope: 'global',
      });
      hookEngine.saveHook({
        id: 'h_turn_end',
        name: 'TurnEnd 记录',
        event: 'TurnEnd',
        kind: 'command',
        command: 'node -e "process.exit(0)"',
        scope: 'global',
      });

      const turnRes = await service.send({ sessionId: session.id, text: '你好' });
      expect(turnRes.assistantMessage?.content).toBe('ok');
      expect(capturedMessages.some((m) => String(m.content).includes('TURN_START_NOTE'))).toBe(true);
      // 静态系统前缀第一条（GENUI_TEACHING_TEXT）与第二条（运行环境摘要）不应被 TURN_START_NOTE 污染
      expect(String(capturedMessages[0]?.content ?? '')).not.toContain('TURN_START_NOTE');
      expect(String(capturedMessages[1]?.content ?? '')).not.toContain('TURN_START_NOTE');

      // 等待异步 TurnEnd 落日志
      await waitFor(() => hookEngine.getRecentLogs().some((l) => l.event === 'TurnEnd'));

      // 2. TurnStart 阻断
      hookEngine.saveHook({
        id: 'h_turn_start',
        name: 'TurnStart 阻断',
        event: 'TurnStart',
        kind: 'command',
        command: 'node -e "console.error(\'禁止本轮启动\');process.exit(2)"',
        scope: 'global',
      });
      await expect(service.send({ sessionId: session.id, text: '再次发送' })).rejects.toThrow(/禁止本轮启动/);
      hookEngine.deleteHook({ id: 'h_turn_start', scope: 'global' });

      // 3. PermissionRequest：普通请求 allow 自动放行；受保护路径即使 allow 也强制回落人工审批
      hookEngine.saveHook({
        id: 'h_perm',
        name: 'PermissionRequest 放行',
        event: 'PermissionRequest',
        kind: 'command',
        command: 'node -e "console.log(JSON.stringify({decision:\'allow\',reason:\'钩子自动批准\'}));"',
        scope: 'global',
      });
      const normalTurn = storage.createTurn({ id: 't_norm', sessionId: session.id, modelId: 'm', providerId: 'p' });
      const normalOutcome = await service.requestAndAuditApproval({
        sessionId: session.id,
        turnId: normalTurn.id,
        callId: 'c_norm',
        action: {
          toolName: 'write_file',
          actionType: 'write',
          normalizedPath: path.join(ws, 'a.txt'),
        },
        summary: '写入工作区文件',
        consequence: '修改 a.txt',
        isProtectedPath: false,
        isCrossWorkspace: false,
      });
      expect(normalOutcome.decision.decision).toBe('approved');
      expect(manualApprovalCount).toBe(0);

      const protectedOutcome = await service.requestAndAuditApproval({
        sessionId: session.id,
        turnId: normalTurn.id,
        callId: 'c_prot',
        action: {
          toolName: 'read_file',
          actionType: 'sensitiveRead',
          normalizedPath: 'C:/mock-secrets/api_database.env',
        },
        summary: '读取受保护路径',
        consequence: '访问凭证目录',
        isProtectedPath: true,
        isCrossWorkspace: false,
      });
      expect(protectedOutcome.decision.decision).toBe('approved');
      expect(manualApprovalCount).toBe(1);

      // 4. PreCompact（compactSessionWithHooks）
      hookEngine.saveHook({
        id: 'h_compact',
        name: 'PreCompact 拦截',
        event: 'PreCompact',
        kind: 'command',
        command: 'node -e "console.error(\'拒绝压缩\');process.exit(2)"',
        scope: 'global',
      });
      const compactBlocked = await service.compactSessionWithHooks({ sessionId: session.id });
      expect(compactBlocked.compacted).toBe(false);
      expect(compactBlocked.message).toContain('拒绝压缩');

      // 5. SessionEnd（setSessionArchived）
      hookEngine.saveHook({
        id: 'h_sess_end',
        name: 'SessionEnd 记录',
        event: 'SessionEnd',
        kind: 'command',
        command: 'node -e "process.exit(0)"',
        scope: 'global',
      });
      service.setSessionArchived({ sessionId: session.id, archived: true });
      await waitFor(() => hookEngine.getRecentLogs().some((l) => l.event === 'SessionEnd'));
    } finally {
      storage.close();
    }
  });

  it('subagent-service.ts 集成：SubagentStart 阻断与 SubagentStop 触发', async () => {
    const dataDir = makeTempDir('jsll-sub-data-');
    const ws = makeTempDir('jsll-sub-ws-');
    const storage = new SqliteStorage({ dataDir });
    try {
      const parent = storage.createSession({ title: 'parent', workspaceRoot: ws });
      const hookEngine = new HookEngine({ storage, dataDir });
      const profileStore = new AgentProfileStore({ dataDir });
      const subagentService = new SubagentService({
        storage,
        profileStore,
        hookEngine,
        runner: {
          async runTurn(req) {
            return { output: `ran:${req.text}` };
          },
          cancel() {},
          isRunning() {
            return false;
          },
        },
      });

      hookEngine.saveHook({
        id: 'h_sub_start',
        name: 'SubagentStart 拦截',
        event: 'SubagentStart',
        kind: 'command',
        command: 'node -e "console.error(\'禁止子智能体启动\');process.exit(2)"',
        scope: 'global',
      });
      const blockedRun = await subagentService.runSubagent({
        parentSessionId: parent.id,
        task: '检查代码',
      });
      expect(blockedRun.ok).toBe(false);
      expect(blockedRun.status).toBe('failed');
      expect(blockedRun.output).toContain('禁止子智能体启动');

      hookEngine.deleteHook({ id: 'h_sub_start', scope: 'global' });
      hookEngine.saveHook({
        id: 'h_sub_stop',
        name: 'SubagentStop 钩子',
        event: 'SubagentStop',
        kind: 'command',
        command: 'node -e "process.exit(0)"',
        scope: 'global',
      });
      const okRun = await subagentService.runSubagent({
        parentSessionId: parent.id,
        task: '检查代码',
      });
      expect(okRun.ok).toBe(true);
      expect(hookEngine.getRecentLogs().some((l) => l.event === 'SubagentStop')).toBe(true);
    } finally {
      storage.close();
    }
  });

  it('inspect_app("hooks") 与 7 条 .strict() IPC schema 校验', async () => {
    expect(validateInspectAppArgs({ section: 'hooks' })).toEqual({ section: 'hooks' });
    const res = (await runInspectAppTool(
      () => ({
        appVersion: '0.1.0',
        sessionId: 's1',
        model: {
          providerId: null,
          modelId: null,
          contextWindowTokens: null,
          usedTokens: null,
          utilizationRatio: null,
        },
        modes: { permissionMode: 'ask', workMode: 'chat' },
        tools: { enabled: [], disabled: [] },
        workspace: { workspaceRoot: null, extraRoots: [] },
        backgroundTasks: { runningCount: 0, totalCount: 0, tasks: [] },
        team: null,
        hooksSystem: {
          totalHooks: 2,
          enabledHooks: 1,
          untrustedHooks: 1,
          projectTrustFiles: 1,
          recentLogCount: 3,
          workspaceRoot: null,
        },
      }),
      { section: 'hooks' },
      { sessionId: 's1' },
    )) as Record<string, unknown>;
    expect(res.ok).toBe(true);
    expect((res.hooksSystem as Record<string, unknown>).totalHooks).toBe(2);

    // 7 条 schema 正反校验
    expect(hookOptionalWorkspaceInputSchema.safeParse(undefined).success).toBe(true);
    expect(hookOptionalWorkspaceInputSchema.safeParse({ extra: 1 }).success).toBe(false);

    expect(
      hookSaveInputSchema.safeParse({
        name: '测试钩子',
        event: 'PreToolUse',
        kind: 'command',
        command: 'echo hi',
        scope: 'global',
      }).success,
    ).toBe(true);
    expect(
      hookSaveInputSchema.safeParse({
        name: '缺命令',
        event: 'PreToolUse',
        kind: 'command',
        scope: 'global',
      }).success,
    ).toBe(false);

    expect(hookDeleteInputSchema.safeParse({ id: 'h1', scope: 'global' }).success).toBe(true);
    expect(hookDeleteInputSchema.safeParse({ id: 'h1', scope: 'global', extra: 1 }).success).toBe(false);

    expect(
      hookUpdateConfigInputSchema.safeParse({
        disabledHookIds: ['h1'],
        autoDiscoverExternal: { projectClaudeHooks: true },
      }).success,
    ).toBe(true);

    expect(
      hookSetTrustInputSchema.safeParse({
        filePath: 'F:/ws/.jiushililu/hooks.json',
        sha256: 'a'.repeat(64),
        trusted: true,
      }).success,
    ).toBe(true);
    expect(
      hookSetTrustInputSchema.safeParse({
        filePath: 'F:/ws/.jiushililu/hooks.json',
        sha256: 'invalid',
        trusted: true,
      }).success,
    ).toBe(false);

    expect(hookTestInputSchema.safeParse({ hookId: 'h1' }).success).toBe(true);
    expect(hookTestInputSchema.safeParse({}).success).toBe(false);

    expect(hookClearLogsInputSchema.safeParse(undefined).success).toBe(true);
  });
});
