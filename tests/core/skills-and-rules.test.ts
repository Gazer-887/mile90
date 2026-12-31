import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BUILTIN_SKILLS } from '../../src/core/skills/builtin-skills.js';
import {
  SkillRegistry,
  parseSkillMarkdown,
} from '../../src/core/skills/skill-registry.js';
import {
  RuleRegistry,
  extractMentionedPaths,
  matchRuleGlobs,
  resolveMatchingRules,
} from '../../src/core/skills/rule-registry.js';
import {
  AgentProfileStore,
  parseAgentProfileMarkdown,
  serializeAgentProfileMarkdown,
} from '../../src/core/subagent/agent-profile-store.js';
import { SubagentService } from '../../src/core/subagent/subagent-service.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { SessionService } from '../../src/core/session-service.js';
import { createToolExecutor } from '../../src/core/tools/executor.js';
import { subagentSaveProfileInputSchema } from '../../src/host/ipc-schemas.js';
import type { SkillsConfig } from '../../src/shared/contracts.js';
import { desktopPathKey } from '../../src/shared/desktop-path-key.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeSkillFile(baseDir: string, slug: string, content: string): string {
  const dir = path.join(baseDir, slug);
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, 'SKILL.md');
  fs.writeFileSync(filePath, content, 'utf8');
  return filePath;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('M6-1 内置技能与 SkillRegistry', () => {
  it('技能配置仅保留第一次挂载，Windows 目录忽略大小写、分隔符和尾斜杠', () => {
    const first = 'C:\\Example\\Skills';
    const duplicate = 'c:/example/skills/';
    expect(desktopPathKey(first)).toBe(desktopPathKey(duplicate));
    expect(desktopPathKey('\\\\Server\\Share\\Tools\\')).toBe(desktopPathKey('//server/SHARE/tools'));
    expect(desktopPathKey('/srv/Skills')).not.toBe(desktopPathKey('/srv/skills'));
    const dataDir = makeTempDir('jsll-skills-mount-');
    const registry = new SkillRegistry({ dataDir, homeDir: dataDir });
    const dirPath = path.join(dataDir, 'Skills');
    registry.updateConfig({ mounts: [
      { id: 'first', dirPath, enabled: false, indexMode: 'on-demand', addedAt: '2026-11-28' },
      {
        id: 'duplicate',
        dirPath: process.platform === 'win32' ? dirPath.toLowerCase().replace(/\\/g, '/') + '/' : dirPath + '/',
        enabled: true,
        indexMode: 'exposed',
        addedAt: '2026-11-28',
      },
    ] });
    expect(registry.getConfig().mounts).toEqual([
      expect.objectContaining({ id: 'first', dirPath, enabled: false, indexMode: 'on-demand' }),
    ]);

    // 真实物理身份查重：不同大小写但不同 (dev, ino) 的独立目录必须保留；同 (dev, ino) 的不同写法合并
    const realUpper = path.join(dataDir, 'RealUpper');
    const realLower = path.join(dataDir, 'realupper');
    fs.mkdirSync(realUpper, { recursive: true });
    const upperResolved = path.resolve(realUpper);
    const lowerResolved = path.resolve(realLower);
    const origRealpath = fs.realpathSync.native.bind(fs);
    const origStat = fs.statSync.bind(fs);
    vi.spyOn(fs.realpathSync, 'native').mockImplementation(((p: fs.PathLike) => {
      if (String(p) === lowerResolved) return lowerResolved;
      if (String(p) === upperResolved) return upperResolved;
      return origRealpath(p);
    }) as typeof fs.realpathSync.native);
    vi.spyOn(fs, 'statSync').mockImplementation(((p: fs.PathLike, opts?: unknown) => {
      if (String(p) === upperResolved) return { dev: 77n, ino: 1001n, isDirectory: () => true } as fs.BigIntStats;
      if (String(p) === lowerResolved) return { dev: 77n, ino: 1002n, isDirectory: () => true } as fs.BigIntStats;
      return origStat(p, opts as never);
    }) as typeof fs.statSync);

    registry.updateConfig({
      mounts: [
        { id: 'm-upper', dirPath: realUpper, enabled: true, indexMode: 'on-demand', addedAt: '2026-11-28' },
        { id: 'm-lower', dirPath: realLower, enabled: true, indexMode: 'on-demand', addedAt: '2026-11-28' },
        { id: 'm-dup', dirPath: `${upperResolved}${path.sep}`, enabled: true, indexMode: 'exposed', addedAt: '2026-11-28' },
      ],
    });
    expect(registry.getConfig().mounts.map((m) => m.id)).toEqual(['m-upper', 'm-lower']);
  });

  it('内置 13 项纯中文技能且分类完整', () => {
    expect(BUILTIN_SKILLS).toHaveLength(13);
    expect(BUILTIN_SKILLS.filter((s) => s.category === 'thinking')).toHaveLength(5);
    expect(BUILTIN_SKILLS.filter((s) => s.category === 'engineering')).toHaveLength(5);
    expect(BUILTIN_SKILLS.filter((s) => s.category === 'meta')).toHaveLength(3);
    expect(BUILTIN_SKILLS.find((s) => s.slug === 'guide')).toMatchObject({
      category: 'meta',
      body: expect.stringContaining("inspect_app({ section: 'capabilities' })"),
    });
    for (const s of BUILTIN_SKILLS) {
      expect(s.name.length).toBeGreaterThan(0);
      expect(s.description.length).toBeGreaterThan(0);
      expect(s.body.length).toBeGreaterThan(30);
    }
  });

  it('按五级优先级覆盖并正确标注 overridesSource / shadowedBy', () => {
    const root = makeTempDir('jsll-skills-prio-');
    const dataDir = path.join(root, 'data');
    const homeDir = path.join(root, 'home');
    const ws = path.join(root, 'workspace');

    writeSkillFile(
      path.join(ws, '.jiushililu', 'skills'),
      'brainstorming',
      '---\nname: 项目级头脑风暴\ndescription: 项目覆盖版\n---\n项目正文',
    );
    writeSkillFile(
      path.join(ws, '.agents', 'skills'),
      'brainstorming',
      '---\nname: 外部头脑风暴\ndescription: 项目外部版\n---\n外部正文',
    );
    writeSkillFile(
      path.join(dataDir, 'skills'),
      'custom-global',
      '---\nname: 全局自建技能\ndescription: 全局描述\n---\n全局正文',
    );

    // 探测 scripts/ 与资源文件
    const customDir = path.join(dataDir, 'skills', 'custom-global');
    fs.mkdirSync(path.join(customDir, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(customDir, 'scripts', 'check.mjs'), 'console.log(1);', 'utf8');
    fs.writeFileSync(path.join(customDir, 'guide.md'), '# Guide', 'utf8');

    const registry = new SkillRegistry({ dataDir, homeDir });
    const overview = registry.listOverview(ws);

    const projectWin = overview.skills.find(
      (s) => s.slug === 'brainstorming' && s.source === 'project',
    );
    const extShadowed = overview.skills.find(
      (s) => s.slug === 'brainstorming' && s.source === 'project-external',
    );
    const builtinShadowed = overview.skills.find(
      (s) => s.slug === 'brainstorming' && s.source === 'builtin',
    );

    expect(projectWin).toBeDefined();
    expect(projectWin?.overridesSource).toBe('project-external');
    expect(projectWin?.shadowedBy).toBeNull();
    expect(extShadowed?.shadowedBy).toBe('project');
    expect(builtinShadowed?.shadowedBy).toBe('project');

    const detail = registry.readSkillContent('global:custom-global', ws);
    expect(detail?.entry.hasExecutableScripts).toBe(true);
    expect(detail?.resourceFiles).toContain('guide.md');
    expect(detail?.resourceFiles).toContain('scripts/check.mjs');
  });

  it('mounted 只读外部池默认按需检索不进首轮提示词，勾选或改 exposed 后才暴露', () => {
    const root = makeTempDir('jsll-skills-mount-');
    const dataDir = path.join(root, 'data');
    const homeDir = path.join(root, 'home');
    const mountDir = path.join(root, 'external-pool');

    writeSkillFile(
      mountDir,
      'external-audit',
      '---\nname: 外部安全审计\ndescription: 专项安全审计技能\ntags: [安全, 审计]\n---\n审计步骤',
    );

    let savedCfg: SkillsConfig | undefined;
    const registry = new SkillRegistry({
      dataDir,
      homeDir,
      loadConfig: () => savedCfg,
      saveConfig: (cfg) => {
        savedCfg = cfg;
      },
    });

    registry.updateConfig({
      mounts: [
        {
          id: 'mount-1',
          dirPath: mountDir,
          label: '共享池',
          enabled: true,
          indexMode: 'on-demand',
          addedAt: new Date().toISOString(),
        },
      ],
    });

    expect(registry.listPromptExposedSkills().some((s) => s.slug === 'external-audit')).toBe(false);
    expect(registry.searchSkills('安全审计').some((s) => s.slug === 'external-audit')).toBe(true);

    // 勾选进 enabledMountedSkillIds 后暴露
    registry.updateConfig({
      enabledMountedSkillIds: ['mounted:mount-1:external-audit'],
    });
    expect(registry.listPromptExposedSkills().some((s) => s.slug === 'external-audit')).toBe(true);

    // 取消勾选并把整池改为 exposed
    registry.updateConfig({
      enabledMountedSkillIds: [],
      mounts: [
        {
          id: 'mount-1',
          dirPath: mountDir,
          label: '共享池',
          enabled: true,
          indexMode: 'exposed',
          addedAt: new Date().toISOString(),
        },
      ],
    });
    expect(registry.listPromptExposedSkills().some((s) => s.slug === 'external-audit')).toBe(true);
  });

  it('saveSkill 自动生成无冲突 slug 并无 BOM UTF-8 原子落盘，deleteSkill 仅删自建', () => {
    const root = makeTempDir('jsll-skills-save-');
    const dataDir = path.join(root, 'data');
    const ws = path.join(root, 'ws');
    fs.mkdirSync(ws, { recursive: true });

    const registry = new SkillRegistry({ dataDir, homeDir: path.join(root, 'home') });
    const first = registry.saveSkill({
      name: '数据库迁移检查',
      description: '修改数据库表结构时使用',
      body: '# 步骤\n1. 核对向后兼容',
      scope: 'project',
      workspaceRoot: ws,
      tags: ['数据库', '迁移'],
    });
    const second = registry.saveSkill({
      name: '数据库迁移检查',
      description: '第二份同名技能',
      body: '# 步骤\n2. 核对索引',
      scope: 'project',
      workspaceRoot: ws,
    });

    expect(first.slug).not.toBe(second.slug);
    expect(first.filePath).toBeTruthy();
    const rawBytes = fs.readFileSync(first.filePath!);
    expect(rawBytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))).toBe(false);
    const parsed = parseSkillMarkdown(rawBytes.toString('utf8'), first.slug);
    expect(parsed.name).toBe('数据库迁移检查');
    expect(parsed.tags).toEqual(['数据库', '迁移']);

    expect(registry.deleteSkill({ slug: first.slug, scope: 'project', workspaceRoot: ws })).toEqual({
      deleted: true,
    });
    expect(registry.readSkillContent(first.id, ws)).toBeNull();
  });

  it('防符号链接逃逸：跳过指向外部的 symlink 技能目录', () => {
    const root = makeTempDir('jsll-skills-symlink-');
    const dataDir = path.join(root, 'data');
    const ws = path.join(root, 'ws');
    const outside = path.join(root, 'outside');
    const skillsDir = path.join(ws, '.jiushililu', 'skills');
    fs.mkdirSync(skillsDir, { recursive: true });
    writeSkillFile(outside, 'evil', '---\nname: 越界\ndescription: 越界\n---\n越界');

    let symlinkCreated = false;
    try {
      fs.symlinkSync(path.join(outside, 'evil'), path.join(skillsDir, 'evil'), 'junction');
      symlinkCreated = true;
    } catch {
      // Windows 无权限创建 symlink 时跳过该断言
    }
    if (symlinkCreated) {
      const registry = new SkillRegistry({ dataDir, homeDir: path.join(root, 'home') });
      const overview = registry.listOverview(ws);
      expect(overview.skills.some((s) => s.slug === 'evil')).toBe(false);
    }
  });
});

describe('M6-1 RuleRegistry 与 Glob 匹配', () => {
  it('文件系统以相反顺序返回时，提示词用的技能和规则清单仍逐字节一致', () => {
    const dataDir = makeTempDir('jsll-stable-discovery-');
    const skills = new SkillRegistry({ dataDir, homeDir: dataDir });
    const rules = new RuleRegistry({ dataDir });
    fs.mkdirSync(path.join(dataDir, 'rules'), { recursive: true });
    for (const name of ['zebra', 'apple']) {
      writeSkillFile(path.join(dataDir, 'skills'), name, `---
name: ${name}
description: 关于 ${name}
---
正文`);
      fs.writeFileSync(path.join(dataDir, 'rules', `${name}.md`), `# ${name}
正文`);
    }
    const scan = () => [skills.listPromptExposedSkills().filter((item) => item.source === 'global').map((item) => item.slug),
      rules.listRulesWithBodies({}).map((item) => item.entry.id)];
    const readdir = fs.readdirSync;
    const reverse = vi.spyOn(fs, 'readdirSync');
    // Dirent 默认字符串相同，先显式制造顺序，避免依赖宿主目录枚举顺序。
    reverse.mockImplementation(((...args: Parameters<typeof readdir>) =>
      readdir(...args).slice().sort((a, b) => {
        const left = typeof a === 'object' && 'name' in a ? String(a.name) : String(a);
        const right = typeof b === 'object' && 'name' in b ? String(b.name) : String(b);
        return left < right ? 1 : left > right ? -1 : 0;
      })) as typeof readdir);
    const reversed = scan();
    reverse.mockRestore();
    expect(reversed).toEqual([['apple', 'zebra'], ['global:apple.md', 'global:zebra.md']]);
    expect(JSON.stringify(reversed)).toBe(JSON.stringify(scan()));
  });
  it('matchRuleGlobs 支持 *、**、?、{a,b} 与 Windows 分隔符', () => {
    expect(matchRuleGlobs('src\\renderer\\App.tsx', ['src/**/*.{ts,tsx}'])).toBe(true);
    expect(matchRuleGlobs('src/App.tsx', ['src/**/App.tsx'])).toBe(true);
    expect(matchRuleGlobs('src/a/b.ts', ['src/*/b.ts'])).toBe(true);
    expect(matchRuleGlobs('src/a/c/b.ts', ['src/*/b.ts'])).toBe(false);
    expect(matchRuleGlobs('src/a1.ts', ['src/a?.ts'])).toBe(true);
    expect(matchRuleGlobs('src/index.ts', ['*.ts'])).toBe(true);
    expect(matchRuleGlobs('src/index.js', ['*.ts'])).toBe(false);
  });

  it('扫描 .jiushililu/rules、.cursor/rules 与 AGENTS.md 并按路径匹配条件规则', () => {
    const root = makeTempDir('jsll-rules-');
    const dataDir = path.join(root, 'data');
    const ws = path.join(root, 'ws');
    fs.mkdirSync(path.join(ws, '.jiushililu', 'rules'), { recursive: true });
    fs.mkdirSync(path.join(ws, '.cursor', 'rules'), { recursive: true });

    fs.writeFileSync(path.join(ws, 'AGENTS.md'), '# 项目规范\n保持纯净 UTF-8', 'utf8');
    fs.writeFileSync(
      path.join(ws, '.jiushililu', 'rules', 'renderer.md'),
      '---\nname: 渲染层规则\nglobs: ["src/renderer/**/*.{ts,tsx}"]\n---\n禁止裸色值',
      'utf8',
    );
    fs.writeFileSync(
      path.join(ws, '.cursor', 'rules', 'always.mdc'),
      '---\ndescription: 常驻规范\nalwaysApply: true\n---\n先读后改',
      'utf8',
    );

    const ruleRegistry = new RuleRegistry({ dataDir });
    const rules = ruleRegistry.listRules({ workspaceRoot: ws });
    expect(rules.some((r) => r.source === 'agents-md' && r.alwaysApply)).toBe(true);
    expect(rules.some((r) => r.source === 'project' && !r.alwaysApply)).toBe(true);
    expect(rules.some((r) => r.source === 'project-external' && r.alwaysApply)).toBe(true);

    const paths = extractMentionedPaths('请修改 `src/renderer/src/App.tsx` 的样式');
    expect(paths).toContain('src/renderer/src/App.tsx');
    const matched = resolveMatchingRules(rules, paths);
    expect(matched.map((m) => m.name)).toEqual(['渲染层规则']);
  });
});

describe('M6-1 工具执行器与子代理 defaultSkills 联动', () => {
  it('activate_skill 只读免审批，manage_skill 主会话走审批落盘而子会话硬拒，inspect_app 返回 skills 段', async () => {
    const root = makeTempDir('jsll-tools-');
    const dataDir = path.join(root, 'data');
    const ws = path.join(root, 'ws');
    fs.mkdirSync(ws, { recursive: true });

    const storage = new SqliteStorage({ dataDir });
    const mainSession = storage.createSession({ title: '主会话', workspaceRoot: ws, kind: 'main' });
    const sideSession = storage.createSession({
      title: '侧边会话',
      workspaceRoot: ws,
      kind: 'side',
      parentSessionId: mainSession.id,
    });
    const turn = storage.createTurn({
      id: 'turn-main-1',
      sessionId: mainSession.id,
      providerId: null,
      modelId: null,
    });
    const sideTurn = storage.createTurn({
      id: 'turn-side-1',
      sessionId: sideSession.id,
      providerId: null,
      modelId: null,
    });

    const skillRegistry = new SkillRegistry({ dataDir, homeDir: path.join(root, 'home') });
    const ruleRegistry = new RuleRegistry({ dataDir });

    let approvalCount = 0;
    let approvedRawPath = '';
    const sessionService = new SessionService({
      storage,
      approvalPort: {
        requestApproval: async (req) => {
          approvalCount += 1;
          approvedRawPath = req.action.normalizedPath ?? '';
          return {
            approvalId: req.id,
            sessionId: req.sessionId,
            actionDigest: req.action.actionDigest,
            decision: 'approved',
            decidedByProcessId: 'test',
            reason: null,
            decidedAt: new Date().toISOString(),
          };
        },
      },
    });
    const executor = createToolExecutor({
      service: sessionService,
      skillRegistry,
      ruleRegistry,
    });

    const listRes = (await executor.executeTool(
      'activate_skill',
      { action: 'list' },
      { sessionId: mainSession.id, turnId: turn.id, callId: 'c1' },
    )) as { ok: boolean; count: number };
    expect(listRes.ok).toBe(true);
    expect(listRes.count).toBe(BUILTIN_SKILLS.length);
    expect(approvalCount).toBe(0);

    const actRes = (await executor.executeTool(
      'activate_skill',
      { action: 'activate', name: 'brainstorming' },
      { sessionId: mainSession.id, turnId: turn.id, callId: 'c2' },
    )) as { ok: boolean; skill: { slug: string; body: string } };
    expect(actRes.ok).toBe(true);
    expect(actRes.skill.slug).toBe('brainstorming');
    expect(actRes.skill.body).toContain('方案头脑风暴');

    // 子会话禁止暴露与调用 manage_skill
    expect(
      executor.getSchemas({ sessionId: sideSession.id }).some((s) => s.name === 'manage_skill'),
    ).toBe(false);
    await expect(
      executor.executeTool(
        'manage_skill',
        { action: 'save', name: '测试', description: '测试', body: '正文' },
        { sessionId: sideSession.id, turnId: sideTurn.id, callId: 'c3' },
      ),
    ).rejects.toThrow();

    // 主会话走 ExecutionGate 审批后落盘，且审批路径与落盘路径完全一致
    const saveRes = (await executor.executeTool(
      'manage_skill',
      {
        action: 'save',
        name: '自动化测试规范',
        description: '写单测时使用',
        body: '# 单测规范\n先测边界',
        scope: 'project',
      },
      { sessionId: mainSession.id, turnId: turn.id, callId: 'c4' },
    )) as { ok: boolean; skill: { slug: string; filePath: string } };
    expect(saveRes.ok).toBe(true);
    expect(approvalCount).toBe(1);
    expect(approvedRawPath.toLowerCase()).toBe(saveRes.skill.filePath.toLowerCase());

    const inspectRes = (await executor.executeTool(
      'inspect_app',
      { section: 'skills' },
      { sessionId: mainSession.id, turnId: turn.id, callId: 'c5' },
    )) as { ok: boolean; skillsSystem: { effectiveSkills: number } };
    expect(inspectRes.ok).toBe(true);
    expect(inspectRes.skillsSystem.effectiveSkills).toBe(BUILTIN_SKILLS.length + 1);

    storage.close();
  });

  it('AgentProfileStore 支持 defaultSkills 往返且兼容旧 .md，SubagentService 自动注入技能正文', async () => {
    const root = makeTempDir('jsll-subagent-skills-');
    const dataDir = path.join(root, 'data');
    const ws = path.join(root, 'ws');
    fs.mkdirSync(ws, { recursive: true });

    const serialized = serializeAgentProfileMarkdown({
      slug: 'reviewer',
      name: '审查专员',
      description: '负责代码审查',
      modelId: null,
      enableWrite: false,
      enableMcp: false,
      workspaceMode: 'inherit',
      autoMatch: true,
      relationMode: 'independent',
      defaultSkills: ['code-review-standards'],
      systemPrompt: '你是代码审查专员。',
    });
    const parsed = parseAgentProfileMarkdown(serialized, 'reviewer');
    expect(parsed.defaultSkills).toEqual(['code-review-standards']);

    const legacyMd = [
      '---',
      'slug: legacy-agent',
      'name: 旧版专员',
      'description: 兼容测试',
      '---',
      '旧版提示词',
    ].join('\n');
    const parsedLegacy = parseAgentProfileMarkdown(legacyMd, 'legacy-agent');
    expect(parsedLegacy.defaultSkills).toBeUndefined();

    const storage = new SqliteStorage({ dataDir });
    const parent = storage.createSession({ title: '主会话', workspaceRoot: ws, kind: 'main' });
    const profileStore = new AgentProfileStore({ dataDir });
    profileStore.saveProfile({
      slug: 'reviewer',
      name: '审查专员',
      description: '负责代码审查',
      systemPrompt: '你是代码审查专员。',
      scope: 'global',
      enableWrite: false,
      defaultSkills: ['code-review-standards'],
    });

    const skillRegistry = new SkillRegistry({ dataDir, homeDir: path.join(root, 'home') });
    let capturedContext: string | null = null;
    const subagentService = new SubagentService({
      storage,
      profileStore,
      skillRegistry,
    });
    subagentService.attachRunner({
      runTurn: async ({ sessionId }) => {
        capturedContext = subagentService.asTurnHooks().describeSubagentContext(sessionId);
        return { output: 'ok' };
      },
      cancel: () => {},
      isRunning: () => false,
    });

    await subagentService.runSubagent({
      parentSessionId: parent.id,
      task: '审查代码',
      agentSlug: 'reviewer',
    });

    expect(capturedContext).toContain('默认装配技能');
    expect(capturedContext).toContain('代码审查标准');

    // 验证 ipc-schemas.ts 中 subagentSaveProfileInputSchema 允许 defaultSkills 透传
    const parsedIpcInput = subagentSaveProfileInputSchema.parse({
      slug: 'reviewer',
      name: '审查专员',
      description: '负责代码审查',
      systemPrompt: '你是代码审查专员。',
      scope: 'global',
      defaultSkills: ['code-review-standards'],
    });
    expect(parsedIpcInput.defaultSkills).toEqual(['code-review-standards']);
    storage.close();
  });
});
