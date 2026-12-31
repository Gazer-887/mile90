import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BUILTIN_COMMANDS } from '../../src/core/commands/builtin-commands.js';
import {
  CommandRegistry,
  expandCommandTemplate,
  normalizeCommandName,
  parseCommandMarkdown,
  parseSlashInput,
  serializeCommandMarkdown,
} from '../../src/core/commands/command-registry.js';
import { SkillRegistry } from '../../src/core/skills/skill-registry.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { SessionService, SESSION_COMPACT_KEY_PREFIX } from '../../src/core/session-service.js';
import { runInspectAppTool } from '../../src/core/tools/inspect-tools.js';
import {
  commandDeleteInputSchema,
  commandOptionalWorkspaceInputSchema,
  commandReadContentInputSchema,
  commandResolveInputSchema,
  commandSaveInputSchema,
  commandUpdateConfigInputSchema,
  sendMessageInputSchema,
  sessionCompactInputSchema,
} from '../../src/host/ipc-schemas.js';
import type { ProviderPort } from '../../src/core/ports.js';
import type { CommandsConfig } from '../../src/shared/contracts.js';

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

describe('M6-2 命令内核与 CommandRegistry', () => {
  it('注册 14 条内置命令及其动作契约', () => {
    expect(BUILTIN_COMMANDS).toHaveLength(14);
    const names = BUILTIN_COMMANDS.map((c) => c.command);
    expect(names).toEqual([
      'btw',
      'plan',
      'goal',
      'compact',
      'team',
      'model',
      'clear',
      'skills',
      'mcp',
      'commands',
      'review',
      'help',
      'guide',
      'ext',
    ]);
    expect(BUILTIN_COMMANDS.find((command) => command.command === 'team')?.argumentHint).toBe('[任务描述]');
    expect(BUILTIN_COMMANDS.find((command) => command.command === 'review')?.actionId).toBe('open_review');
    expect(BUILTIN_COMMANDS.find((command) => command.command === 'help'))
      .toMatchObject({ actionId: 'open_help', argumentHint: null });
    expect(BUILTIN_COMMANDS.find((command) => command.command === 'guide'))
      .toMatchObject({ actionId: 'open_guide', argumentHint: '[问题]' });
    expect(BUILTIN_COMMANDS.find((command) => command.command === 'ext')?.actionId).toBe('open_external_cli');
    for (const cmd of BUILTIN_COMMANDS) {
      expect(cmd.title.length).toBeGreaterThan(0);
      expect(cmd.description.length).toBeGreaterThan(0);
      expect(cmd.body.length).toBeGreaterThan(10);
    }
  });

  it('parseSlashInput 与 expandCommandTemplate 正确处理路径防误触、$ARGUMENTS、$1/$2 与无占位符追加', () => {
    expect(parseSlashInput('/usr/local/bin')).toBeNull();
    expect(parseSlashInput('//double/slash')).toBeNull();
    expect(parseSlashInput('普通文本 /plan')).toBeNull();
    expect(parseSlashInput('  /Review  第一行\n第二行  ')).toEqual({
      command: 'review',
      args: '第一行\n第二行',
    });

    expect(expandCommandTemplate('请审查 $ARGUMENTS 的改动', 'src/a.ts  --strict')).toBe(
      '请审查 src/a.ts  --strict 的改动',
    );
    expect(expandCommandTemplate('对比 $1 与 $2 并说明 $3', '"file a.ts" \'file b.ts\'')).toBe(
      '对比 file a.ts 与 file b.ts 并说明',
    );
    expect(expandCommandTemplate('请帮我做一次深度代码审查', '重点检查边界条件')).toBe(
      '请帮我做一次深度代码审查\n\n重点检查边界条件',
    );
    expect(normalizeCommandName('  ///My_Cmd  ')).toBe('my_cmd');
  });

  it('五级扫描优先级、内置保护、.claude/commands 子目录与开关治理', () => {
    const root = makeTempDir('jsll-cmd-prio-');
    const dataDir = path.join(root, 'data');
    const ws = path.join(root, 'ws');
    const homeDir = path.join(root, 'home');

    // 1. 磁盘放置同名 builtin 文件（plan.md）应被内置命令遮蔽
    const projCmdDir = path.join(ws, '.jiushililu', 'commands');
    fs.mkdirSync(projCmdDir, { recursive: true });
    fs.writeFileSync(path.join(projCmdDir, 'plan.md'), '---\ndescription: 试图覆盖\n---\n假计划', 'utf8');
    fs.writeFileSync(path.join(projCmdDir, 'deploy.md'), '---\ndescription: 项目部署\n---\n项目部署 $ARGUMENTS', 'utf8');

    // 2. .claude/commands 含同名 deploy.md 与子目录 sub/review.md
    const claudeSubDir = path.join(ws, '.claude', 'commands', 'sub');
    fs.mkdirSync(claudeSubDir, { recursive: true });
    fs.writeFileSync(path.join(ws, '.claude', 'commands', 'deploy.md'), '外部部署', 'utf8');
    fs.writeFileSync(path.join(claudeSubDir, 'review.md'), '子目录审查 $1', 'utf8');
    // 超过 maxDepth=2 的深层目录应被跳过
    const tooDeepDir = path.join(ws, '.claude', 'commands', 'a', 'b', 'c');
    fs.mkdirSync(tooDeepDir, { recursive: true });
    fs.writeFileSync(path.join(tooDeepDir, 'deep.md'), '太深了', 'utf8');

    // 3. 全局命令含同名 deploy.md 与独有 note.md
    const globalCmdDir = path.join(dataDir, 'commands');
    fs.mkdirSync(globalCmdDir, { recursive: true });
    fs.writeFileSync(path.join(globalCmdDir, 'deploy.md'), '全局部署', 'utf8');
    fs.writeFileSync(path.join(globalCmdDir, 'note.md'), '全局笔记', 'utf8');

    let persistedConfig: CommandsConfig | undefined;
    const skillRegistry = new SkillRegistry({ dataDir, homeDir });
    const registry = new CommandRegistry({
      dataDir,
      skillRegistry,
      loadConfig: () => persistedConfig,
      saveConfig: (cfg) => {
        persistedConfig = cfg;
      },
    });

    const overview = registry.listOverview(ws);
    const builtinPlan = overview.commands.find((c) => c.id === 'builtin:plan');
    const projectPlan = overview.commands.find((c) => c.id === 'project:plan');
    expect(builtinPlan?.shadowedBy).toBeNull();
    expect(builtinPlan?.overridesSource).toBe('project');
    expect(projectPlan?.shadowedBy).toBe('builtin');

    const projDeploy = overview.commands.find((c) => c.id === 'project:deploy');
    const extDeploy = overview.commands.find((c) => c.id === 'project-external:deploy');
    const globalDeploy = overview.commands.find((c) => c.id === 'global:deploy');
    expect(projDeploy?.shadowedBy).toBeNull();
    expect(projDeploy?.overridesSource).toBe('project-external');
    expect(extDeploy?.shadowedBy).toBe('project');
    expect(globalDeploy?.shadowedBy).toBe('project');

    const subReview = overview.commands.find((c) => c.command === 'sub:review');
    expect(subReview?.source).toBe('project-external');
    expect(subReview?.readonly).toBe(true);
    expect(overview.commands.find((c) => c.command === 'a:b:c:deep')).toBeUndefined();

    // 技能投影与 resolveInput
    const skillCmd = overview.commands.find((c) => c.source === 'skill');
    expect(skillCmd).toBeDefined();
    const resolvedSkill = registry.resolveInput(`/${skillCmd!.command} 帮我梳理需求`, ws);
    expect(resolvedSkill).toMatchObject({
      matched: true,
      kind: 'skill',
      skillSlug: skillCmd!.skillSlug,
      userText: '帮我梳理需求',
    });

    const resolvedDeploy = registry.resolveInput('/deploy prod', ws);
    expect(resolvedDeploy).toEqual({
      matched: true,
      kind: 'prompt',
      command: 'deploy',
      title: 'deploy',
      args: 'prod',
      expandedPrompt: '项目部署 prod',
      source: 'project',
    });

    // 关闭 projectClaudeCommands 开关
    const afterToggle = registry.updateConfig(
      { autoDiscoverExternal: { projectClaudeCommands: false } },
      ws,
    );
    expect(afterToggle.commands.find((c) => c.source === 'project-external')).toBeUndefined();
    expect(persistedConfig?.autoDiscoverExternal.projectClaudeCommands).toBe(false);
  });

  it('原子无 BOM 写入、改名清理旧文件、内置保护与路径穿越拒绝', () => {
    const root = makeTempDir('jsll-cmd-write-');
    const dataDir = path.join(root, 'data');
    const ws = path.join(root, 'ws');
    fs.mkdirSync(ws, { recursive: true });

    const registry = new CommandRegistry({ dataDir });

    expect(() =>
      registry.saveCommand({
        command: 'plan',
        description: '不允许覆盖内置',
        body: 'nope',
        scope: 'project',
        workspaceRoot: ws,
      }),
    ).toThrow(/内置/);

    expect(() =>
      registry.saveCommand({
        command: '../escape',
        description: '越界',
        body: 'nope',
        scope: 'project',
        workspaceRoot: ws,
      }),
    ).toThrow(/非法命令名/);

    const saved = registry.saveCommand({
      command: 'review-pr',
      title: 'PR 审查',
      description: '审查指定 PR 改动',
      argumentHint: '<pr-number>',
      body: '请审查 PR #$1',
      scope: 'project',
      workspaceRoot: ws,
    });
    expect(saved.id).toBe('project:review-pr');
    expect(saved.filePath).toBeTruthy();

    const rawBytes = fs.readFileSync(saved.filePath!);
    expect(rawBytes[0] === 0xef && rawBytes[1] === 0xbb && rawBytes[2] === 0xbf).toBe(false);
    const parsed = parseCommandMarkdown(rawBytes.toString('utf8'), 'review-pr');
    expect(parsed.title).toBe('PR 审查');
    expect(parsed.argumentHint).toBe('<pr-number>');

    // 改名时删除旧文件
    const renamed = registry.saveCommand({
      command: 'pr-check',
      previousCommand: 'review-pr',
      description: '检查 PR',
      body: '请检查 PR #$1',
      scope: 'project',
      workspaceRoot: ws,
    });
    expect(renamed.id).toBe('project:pr-check');
    expect(fs.existsSync(saved.filePath!)).toBe(false);
    expect(fs.existsSync(renamed.filePath!)).toBe(true);

    // 路径穿越删除拒绝
    expect(() =>
      registry.deleteCommand({ command: '../escape', scope: 'project', workspaceRoot: ws }),
    ).toThrow(/非法命令名/);

    // 正常删除
    expect(registry.deleteCommand({ command: 'pr-check', scope: 'project', workspaceRoot: ws })).toEqual({
      deleted: true,
    });
    expect(fs.existsSync(renamed.filePath!)).toBe(false);

    // serializeCommandMarkdown 输出无 BOM LF
    const md = serializeCommandMarkdown({
      title: '测试',
      description: '描述',
      body: '正文\r\n第二行',
    });
    expect(md.includes('\r\n')).toBe(false);
    expect(md.startsWith('---')).toBe(true);
  });

  it('SessionService.compactSession 真实裁剪历史、保留 focus 并在后续轮次维持静态前缀缓存与 forcedSkillSlugs 注入', async () => {
    const root = makeTempDir('jsll-cmd-session-');
    const dataDir = path.join(root, 'data');
    const ws = path.join(root, 'ws');
    fs.mkdirSync(ws, { recursive: true });

    const storage = new SqliteStorage({ dataDir });
    try {
      const session = storage.createSession({ title: '测试会话', workspaceRoot: ws, kind: 'main' });
      storage.saveProviderConfig({
        id: 'mock-provider',
        name: 'Mock',
        protocol: 'openai-compatible',
        baseUrl: 'https://example.com/v1',
        defaultModelId: 'mock-model',
      });
      storage.setSessionModel(session.id, { providerId: 'mock-provider', modelId: 'mock-model' });

      const skillRegistry = new SkillRegistry({ dataDir, homeDir: path.join(root, 'home') });
      const capturedCalls: Array<Array<{ role: string; content: unknown }>> = [];

      const mockProvider: ProviderPort = {
        name: 'mock-provider',
        async *streamTurn(req) {
          capturedCalls.push(req.messages.map((m) => ({ role: m.role, content: m.content })));
          yield { type: 'text-delta', delta: '收到' };
          yield { type: 'finish', finishReason: 'stop' };
        },
      };

      const service = new SessionService({
        storage,
        providerPort: mockProvider,
        credentialPort: {
          hasKey: async () => true,
          getKey: async () => 'sk-test-123',
          setKey: async () => {},
          deleteKey: async () => {},
        },
        skillRegistry,
      });

      // 消息不足 2 条时不压缩
      const emptyCompact = service.compactSession({ sessionId: session.id });
      expect(emptyCompact.compacted).toBe(false);

      // 连续跑 3 轮（产生 6 条消息）
      await service.send({ sessionId: session.id, text: '第一轮问题：设计登录模块' });
      await service.send({ sessionId: session.id, text: '第二轮问题：补充 JWT 刷新' });
      await service.send({ sessionId: session.id, text: '第三轮问题：增加限流保护' });

      const beforeCompactMsgs = capturedCalls[capturedCalls.length - 1]!;
      const staticSystemCount = beforeCompactMsgs.filter(
        (m) => m.role === 'system' && typeof m.content === 'string' && m.content.includes('运行环境摘要'),
      ).length;
      expect(staticSystemCount).toBe(1);

      // 手动压缩并带 focus
      const compactRes = service.compactSession({
        sessionId: session.id,
        focus: '保留 JWT 密钥轮换约定',
      });
      expect(compactRes.compacted).toBe(true);
      expect(compactRes.droppedCount).toBeGreaterThan(0);
      expect(compactRes.keptCount).toBeGreaterThan(0);

      // 第四轮携带 forcedSkillSlugs 发送
      await service.send({
        sessionId: session.id,
        text: '第四轮问题：请开始实现',
        forcedSkillSlugs: ['brainstorming', 'brainstorming'],
      });

      const afterMsgs = capturedCalls[capturedCalls.length - 1]!;
      const summaryIdx = afterMsgs.findIndex(
        (m) =>
          m.role === 'system' &&
          typeof m.content === 'string' &&
          m.content.includes('用户指定重点保留') &&
          m.content.includes('保留 JWT 密钥轮换约定'),
      );
      const envSystemIdx = afterMsgs.findIndex(
        (m) =>
          m.role === 'system' &&
          typeof m.content === 'string' &&
          m.content.includes('运行环境摘要'),
      );
      const forcedSkillIdx = afterMsgs.findIndex(
        (m) =>
          m.role === 'system' &&
          typeof m.content === 'string' &&
          m.content.includes('本轮显式激活技能'),
      );
      const lastUserIdx = afterMsgs.findIndex(
        (m) => m.role === 'user' && m.content === '第四轮问题：请开始实现',
      );

      expect(envSystemIdx).toBeGreaterThanOrEqual(0);
      // 压缩摘要在静态 systemMessages 之后，不污染静态前缀
      expect(summaryIdx).toBeGreaterThan(envSystemIdx);
      // 已被压缩的早期第一轮问题不应再出现在回放历史中
      expect(afterMsgs.some((m) => m.content === '第一轮问题：设计登录模块')).toBe(false);
      // forcedSkillSlugs 注入在 trailingMessages（摘要与历史之后、当前 userMessage 之前）
      expect(forcedSkillIdx).toBeGreaterThan(summaryIdx);
      expect(forcedSkillIdx).toBeLessThan(lastUserIdx);
    } finally {
      storage.close();
    }
  });

  it('7 条新增 .strict() IPC schema 与 sendMessageInputSchema 拒绝多余字段', () => {
    expect(() =>
      sessionCompactInputSchema.parse({ sessionId: 's1', focus: 'keep', extra: 1 }),
    ).toThrow();
    expect(() =>
      commandOptionalWorkspaceInputSchema.parse({ workspaceRoot: 'F:/repo', extra: 1 }),
    ).toThrow();
    expect(() =>
      commandReadContentInputSchema.parse({ commandId: 'builtin:plan', extra: 1 }),
    ).toThrow();
    expect(() =>
      commandSaveInputSchema.parse({
        command: 'my-cmd',
        description: 'desc',
        body: 'body',
        scope: 'global',
        extra: 1,
      }),
    ).toThrow();
    expect(() =>
      commandDeleteInputSchema.parse({ command: 'my-cmd', scope: 'global', extra: 1 }),
    ).toThrow();
    expect(() =>
      commandUpdateConfigInputSchema.parse({ disabledCommandIds: ['a'], extra: 1 }),
    ).toThrow();
    expect(() =>
      commandResolveInputSchema.parse({ text: '/plan', extra: 1 }),
    ).toThrow();

    const okSend = sendMessageInputSchema.parse({
      sessionId: 's1',
      text: 'hi',
      forcedSkillSlugs: ['brainstorming'],
    });
    expect(okSend.forcedSkillSlugs).toEqual(['brainstorming']);
  });

  it('重复 compactSession 游标单调递增并保留首次摘要；forcedSkillSlugs 忽略不存在或已禁用技能；inspect_app commandsSystem 脱敏透视', async () => {
    const root = makeTempDir('jsll-cmd-edge-');
    const dataDir = path.join(root, 'data');
    const ws = path.join(root, 'ws');
    fs.mkdirSync(ws, { recursive: true });

    const storage = new SqliteStorage({ dataDir });
    try {
      const session = storage.createSession({ title: '重复压缩会话', workspaceRoot: ws, kind: 'main' });
      storage.saveProviderConfig({
        id: 'mock-provider',
        name: 'Mock',
        protocol: 'openai-compatible',
        baseUrl: 'https://example.com/v1',
        defaultModelId: 'mock-model',
      });
      storage.setSessionModel(session.id, { providerId: 'mock-provider', modelId: 'mock-model' });

      const skillRegistry = new SkillRegistry({ dataDir, homeDir: path.join(root, 'home') });
      // 禁用 brainstorming，验证 forcedSkillSlugs 不会误注入禁用或不存在的技能
      skillRegistry.updateConfig({ disabledSkillIds: ['builtin:brainstorming'] }, ws);

      const capturedCalls: Array<Array<{ role: string; content: unknown }>> = [];
      const mockProvider: ProviderPort = {
        name: 'mock-provider',
        async *streamTurn(req) {
          capturedCalls.push(req.messages.map((m) => ({ role: m.role, content: m.content })));
          yield { type: 'text-delta', delta: '收到' };
          yield { type: 'finish', finishReason: 'stop' };
        },
      };

      const service = new SessionService({
        storage,
        providerPort: mockProvider,
        credentialPort: {
          hasKey: async () => true,
          getKey: async () => 'sk-test-123',
          setKey: async () => {},
          deleteKey: async () => {},
        },
        skillRegistry,
      });

      await service.send({ sessionId: session.id, text: '第一轮：初始化数据库表结构' });
      await service.send({ sessionId: session.id, text: '第二轮：实现用户注册接口' });
      await service.send({ sessionId: session.id, text: '第三轮：补全单元测试' });

      const firstCompact = service.compactSession({
        sessionId: session.id,
        focus: '首次重点：保留数据库索引设计',
      });
      expect(firstCompact.compacted).toBe(true);
      const stateAfterFirst = storage.getAppState(`${SESSION_COMPACT_KEY_PREFIX}${session.id}`) as {
        compactedBeforeSeq: number;
        summary: string;
      };

      await service.send({ sessionId: session.id, text: '第四轮：增加限流中间件' });
      await service.send({ sessionId: session.id, text: '第五轮：完善错误码文档' });

      const secondCompact = service.compactSession({
        sessionId: session.id,
        focus: '二次重点：保留限流阈值配置',
      });
      expect(secondCompact.compacted).toBe(true);
      const stateAfterSecond = storage.getAppState(`${SESSION_COMPACT_KEY_PREFIX}${session.id}`) as {
        compactedBeforeSeq: number;
        summary: string;
      };

      expect(stateAfterSecond.compactedBeforeSeq).toBeGreaterThan(stateAfterFirst.compactedBeforeSeq);
      expect(stateAfterSecond.summary).toContain('二次重点：保留限流阈值配置');
      expect(stateAfterSecond.summary).toContain('早期压缩摘要（延续保留）');
      expect(stateAfterSecond.summary).toContain('首次重点：保留数据库索引设计');
      expect(stateAfterSecond.summary.length).toBeLessThanOrEqual(4_000);

      // forcedSkillSlugs 传入不存在的技能与已禁用的 brainstorming，不得误注入
      await service.send({
        sessionId: session.id,
        text: '第六轮：验证技能过滤',
        forcedSkillSlugs: ['nonexistent-skill-xyz', 'brainstorming'],
      });
      const lastMsgs = capturedCalls[capturedCalls.length - 1]!;
      expect(
        lastMsgs.some(
          (m) => typeof m.content === 'string' && m.content.includes('本轮显式激活技能'),
        ),
      ).toBe(false);

      // inspect_app({ section: 'commands' }) 与 commandsSystem 脱敏透视核验
      const commandRegistry = new CommandRegistry({ dataDir, skillRegistry });
      const overview = commandRegistry.listOverview(ws);
      const inspectRes = (await runInspectAppTool(
        () => ({
          appVersion: '0.1.0-test',
          sessionId: session.id,
          model: {
            providerId: 'mock-provider',
            modelId: 'mock-model',
            contextWindowTokens: 128_000,
            usedTokens: 0,
            utilizationRatio: 0,
          },
          modes: { permissionMode: 'full', workMode: 'chat' },
          tools: { enabled: ['inspect_app'], disabled: [] },
          workspace: { workspaceRoot: ws, extraRoots: [] },
          backgroundTasks: { runningCount: 0, totalCount: 0, tasks: [] },
          team: null,
          commandsSystem: {
            totalCommands: overview.commands.length,
            effectiveCommands: overview.effectiveCommandCount,
            builtinCommands: overview.commands.filter((c) => c.source === 'builtin').length,
            customCommands: overview.customCommandCount,
            skillCommands: overview.skillCommandCount,
            workspaceRoot: ws,
          },
        }),
        { section: 'commands' },
        { sessionId: session.id },
      )) as Record<string, unknown>;

      expect(inspectRes.ok).toBe(true);
      expect(inspectRes.commandsSystem).toEqual({
        totalCommands: overview.commands.length,
        effectiveCommands: overview.effectiveCommandCount,
        builtinCommands: 14,
        customCommands: 0,
        skillCommands: overview.skillCommandCount,
        workspaceRoot: ws,
      });
    } finally {
      storage.close();
    }
  });
});
