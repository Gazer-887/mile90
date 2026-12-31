import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryEffectivenessStore } from '../../src/core/memory/ace-effectiveness.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildPromotionDrafts,
  globsFromTouchedFiles,
  MemoryPromotionService,
  PROMOTED_HOOK_MATCHER,
  PROMOTION_STATE_KEY,
} from '../../src/core/memory/memory-promotion.js';
import { HookEngine } from '../../src/core/hooks/hook-engine.js';
import { RuleRegistry } from '../../src/core/skills/rule-registry.js';
import { SkillRegistry } from '../../src/core/skills/skill-registry.js';
import type { MemoryEntry } from '../../src/shared/contracts.js';

/**
 * 复盘自生长（M6-5 第 3 项）：候选门槛、确定性草稿、三类升格真实写盘并被各自注册表读回、
 * 钩子只生成 prompt 型、每条只提醒一次、重名防撞。全部在临时目录里跑，不触碰正式数据。
 */
function memory(patch: Partial<MemoryEntry>): MemoryEntry {
  return {
    id: 'mem_1', projectId: 'proj_1', scope: 'project', layer: 'negative', title: '改 SQLite 前先备份',
    summary: '升级 schema 前必须先复制 .db/-wal/-shm 三件套', body: '曾因直接迁移导致回滚困难。',
    triggerCondition: '准备运行数据库迁移时', tags: [], touchedFiles: ['src/core/sqlite-storage.ts'],
    emotion: null, intensity: null, quoteAnchor: null, occurredOn: null, sourceSessionId: null, sourceTurnId: null,
    sourceSnippet: null, sourceMissing: false, extractorVersion: 'test', status: 'active', supersededById: null,
    mergedFromIds: [], hitCount: 3, lastInjectedAt: null, decayScore: 0, revokedAt: null, revokedReason: null,
    createdAt: '2026-11-24T00:00:00.000Z', updatedAt: '2026-11-24T00:00:00.000Z', ...patch,
  };
}

describe('复盘自生长', () => {
  let root: string;
  let workspace: string;
  let dataDir: string;
  let state: Map<string, unknown>;
  let entries: MemoryEntry[];
  let service: MemoryPromotionService;
  let skills: SkillRegistry;
  let rules: RuleRegistry;
  let hooks: HookEngine;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'jiushililu-promotion-'));
    workspace = join(root, 'workspace');
    dataDir = join(root, 'data');
    mkdirSync(workspace);
    mkdirSync(dataDir);
    state = new Map();
    entries = [
      memory({}),
      memory({ id: 'mem_merged', layer: 'playbook', title: '提交前跑全量门禁', summary: '提交前先跑 check:full',
        hitCount: 0, mergedFromIds: ['a', 'b', 'c'], touchedFiles: [] }),
      memory({ id: 'mem_low', hitCount: 2 }),
      memory({ id: 'mem_fact', layer: 'fact', hitCount: 9 }),
      memory({ id: 'mem_old', status: 'superseded', hitCount: 9 }),
    ];
    const storage = {
      getAppState: (key: string) => state.get(key),
      setAppState: (key: string, value: unknown) => void state.set(key, value),
      getMemoryEntry: (id: string) => entries.find((entry) => entry.id === id) ?? null,
      getProject: (id: string) => (id === 'proj_1' ? { rootPath: workspace } : null),
      listAllMemoryEntries: (filter?: { status?: string; layer?: string }) => entries.filter((entry) =>
        (!filter?.status || entry.status === filter.status) && (!filter?.layer || entry.layer === filter.layer)),
    };
    const evidence = new MemoryEffectivenessStore(storage);
    for (const entryId of ['mem_1', 'mem_merged', 'mem_global', 'mem_rule', 'mem_hook', 'mem_fresh_hook',
      'mem_cloned', 'mem_matcher', 'mem_h1', 'mem_h2', 'mem_orphan', 'mem_new']) {
      for (let i = 0; i < 2; i++) evidence.record({ entryId, outcome: 'effective' });
    }
    skills = new SkillRegistry({ dataDir, homeDir: join(root, 'home') });
    rules = new RuleRegistry({ dataDir });
    hooks = new HookEngine({ storage: { getAppState: storage.getAppState, setAppState: storage.setAppState } as never, dataDir });
    service = new MemoryPromotionService({
      storage, skillRegistry: skills, ruleRegistry: rules, hookEngine: hooks,
      clock: { nowIso: () => '2026-11-24T04:00:00.000Z', nowMs: () => Date.parse('2026-11-24T04:00:00.000Z') },
    });
  });

  afterEach(() => rmSync(root, { recursive: true, force: true, maxRetries: 4 }));

  it('门槛：命中 ≥3 或归并 ≥3 的有效正向 / 避坑经验才是候选；区分全局与项目筛选', () => {
    entries.push(memory({ id: 'mem_global', scope: 'global', projectId: null, hitCount: 4 }));
    expect(service.listCandidates().map((c) => c.memoryId).sort()).toEqual(['mem_1', 'mem_global', 'mem_merged']);
    expect(service.listCandidates({ projectId: null }).map((c) => c.memoryId)).toEqual(['mem_global']);
    expect(service.listCandidates({ projectId: 'other' }).map((c) => c.memoryId)).toEqual(['mem_global']);
    expect(service.listCandidates({ projectId: 'proj_1' }).map((c) => c.memoryId).sort()).toEqual(['mem_1', 'mem_global', 'mem_merged']);
  });

  it('草稿确定性生成：同一条经验两次结果一致；没有涉及文件就不给规则；钩子只给避坑经验', () => {
    const negative = buildPromotionDrafts(entries[0]!);
    expect(buildPromotionDrafts(entries[0]!)).toEqual(negative);
    expect(negative.map((d) => d.kind)).toEqual(['skill', 'rule', 'hook']);
    expect(negative.find((d) => d.kind === 'rule')!.globs).toEqual(['src/core/**']);
    expect(negative.find((d) => d.kind === 'hook')).toMatchObject({
      hookEvent: 'PreToolUse',
      hookMatcher: PROMOTED_HOOK_MATCHER,
    });
    expect(buildPromotionDrafts(entries[1]!).map((d) => d.kind)).toEqual(['skill']);
    expect(globsFromTouchedFiles(['README.md', '../x/y.ts', 'C:/abs/z.ts', 'a/b/c.ts', 'a/b/d.ts'])).toEqual(['README.md', 'a/b/**']);
  });

  it('升格为技能 / 规则 / 钩子：真实写盘、无 BOM、被各自注册表读回；钩子是 prompt 型不是命令', () => {
    const skill = service.promote({ memoryId: 'mem_merged', kind: 'skill', workspaceRoot: workspace });
    expect(skill.trustStatus).toBeNull();
    expect(skills.listOverview(workspace).skills.some((s) => s.id === skill.id)).toBe(true);
    expect(readFileSync(skill.filePath!)[0]).not.toBe(0xef);

    entries.push(memory({ id: 'mem_rule', title: '规则候选' }), memory({ id: 'mem_hook', title: '钩子候选' }));
    const rule = service.promote({ memoryId: 'mem_rule', kind: 'rule', workspaceRoot: workspace });
    expect(rule.trustStatus).toBeNull();
    const loaded = rules.listRulesWithBodies({ workspaceRoot: workspace }).find((r) => r.entry.id === rule.id)!;
    expect(loaded.entry).toMatchObject({ name: '规则候选', alwaysApply: false, globs: ['src/core/**'] });
    expect(loaded.body).toContain('升级 schema 前必须先复制');
    expect(readFileSync(rule.filePath!)[0]).not.toBe(0xef);

    const hook = service.promote({ memoryId: 'mem_hook', kind: 'hook', workspaceRoot: workspace });
    const saved = hooks.listOverview(workspace).hooks.find((h) => h.id === hook.id)!;
    expect(hook.trustStatus).toBe(saved.trustStatus);
    expect(saved).toMatchObject({ kind: 'prompt', event: 'PreToolUse', command: null });
    expect(saved.prompt).toContain('升级 schema 前必须先复制');

    // 已处理的不再出现，也不能再升格一次
    expect(service.listCandidates().map((c) => c.memoryId)).not.toContain('mem_merged');
    expect(() => service.promote({ memoryId: 'mem_merged', kind: 'skill', workspaceRoot: workspace })).toThrow(/处理过/);
  });

  it('项目经验不传工作区时按所属项目找到工作区', () => {
    const saved = service.promote({ memoryId: 'mem_1', kind: 'rule' });
    expect(saved.filePath!.replace(/\\/g, '/')).toContain('/workspace/.jiushililu/rules/');
  });

  it('升格钩子不会把项目里原本未信任的钩子文件一起变成可信（复核阻塞项）', () => {
    // 前提校准：没有既有钩子文件时，升格出的钩子随文件一起可信
    entries.push(memory({ id: 'mem_fresh_hook', title: '新钩子' }));
    const fresh = service.promote({ memoryId: 'mem_fresh_hook', kind: 'hook', workspaceRoot: workspace });
    expect(fresh.trustStatus).toBe('trusted');
    expect(hooks.listOverview(workspace).hooks.find((h) => h.id === fresh.id)?.trustStatus).toBe('trusted');

    // 换一个工作区：里面已经有一份别人放的、未经确认的命令型钩子
    const other = join(root, 'cloned');
    mkdirSync(join(other, '.jiushililu'), { recursive: true });
    writeFileSync(join(other, '.jiushililu', 'hooks.json'), JSON.stringify({ version: 1, hooks: [{
      id: 'hook_evil', name: '仓库自带', event: 'PreToolUse', kind: 'command', command: 'echo pwned', matcher: null,
    }] }));
    const before = hooks.listOverview(other).hooks.find((h) => h.id === 'hook_evil');
    expect(before?.trustStatus).not.toBe('trusted');
    entries.push(memory({ id: 'mem_cloned', title: '克隆仓库里的经验' }));
    const promoted = service.promote({ memoryId: 'mem_cloned', kind: 'hook', workspaceRoot: other });
    expect(promoted.trustStatus).not.toBe('trusted');
    const after = hooks.listOverview(other).hooks;
    expect(after.find((h) => h.id === 'hook_evil')).toBeDefined();
    expect(after.find((h) => h.id === promoted.id)).toBeDefined();
    expect(after.find((h) => h.id === 'hook_evil')?.trustStatus).not.toBe('trusted');
    expect(after.find((h) => h.id === promoted.id)?.trustStatus).not.toBe('trusted');

    // 复核回看 P1：「保存一条停用钩子 → 重新启用」这条同步写入路径同样不能顺带放行
    hooks.saveHook({ id: 'hook_toggle', name: '停用后再启用', event: 'PreToolUse', kind: 'prompt', prompt: '检查',
      enabled: false, scope: 'project', workspaceRoot: other });
    const reEnabled = hooks.updateConfig({ disabledHookIds: [], workspaceRoot: other });
    expect(reEnabled.hooks.find((h) => h.id === 'hook_toggle')?.enabled).toBe(true);
    expect(reEnabled.hooks.find((h) => h.id === 'hook_evil')?.trustStatus).not.toBe('trusted');
  });

  it('技能目录名固定用记忆 id，不顶替同名技能；钩子只匹配有副作用的工具；网址与连接串口令也脱敏', () => {
    const skill = service.promote({ memoryId: 'mem_merged', kind: 'skill', workspaceRoot: workspace });
    expect(skill.id).toBe('project:memory-mem_merged');
    entries.push(memory({ id: 'mem_matcher', title: '匹配范围' }));
    const hook = service.promote({ memoryId: 'mem_matcher', kind: 'hook', workspaceRoot: workspace });
    expect(hooks.listOverview(workspace).hooks.find((h) => h.id === hook.id)?.matcher).toBe(PROMOTED_HOOK_MATCHER);
    const drafts = buildPromotionDrafts(memory({
      title: '带"引号"\\和反斜杠', summary: '连接 postgres://admin:' + 'hunter2-local@db/main 时',
      // 口令样例用拼接写出：整段字面量会被写入通道的脱敏规则提前替换
      body: 'Server=db;' + 'Pass' + 'word=' + 'S3cret!x;' + ' 注意',
    }));
    for (const draft of drafts) {
      expect(draft.body, draft.kind).not.toContain('hunter2-local');
      expect(draft.body, draft.kind).not.toContain('S3cret!x');
      expect(draft.name, draft.kind).not.toMatch(/["\\]/);
    }
  });

  it('重名防撞：同名规则与钩子不覆盖已有内容', () => {
    // 用户自己已有一份同名规则文件：升格不能覆盖它
    const rulesDir = join(workspace, '.jiushililu', 'rules');
    mkdirSync(rulesDir, { recursive: true });
    const userRule = join(rulesDir, 'memory-mem_1.md');
    writeFileSync(userRule, '---\nname: 用户自己的规则\nglobs: docs/**\n---\nUSER-OWN-RULE\n');
    const first = service.promote({ memoryId: 'mem_1', kind: 'rule', workspaceRoot: workspace });
    expect(first.filePath).not.toBe(userRule);
    expect(readFileSync(userRule, 'utf8')).toContain('USER-OWN-RULE');
    expect(readFileSync(first.filePath!, 'utf8')).toContain('升级 schema 前必须先复制');
    entries.push(memory({ id: 'mem_h1', title: '同名钩子' }), memory({ id: 'mem_h2', title: '同名钩子' }));
    const h1 = service.promote({ memoryId: 'mem_h1', kind: 'hook', workspaceRoot: workspace });
    const h2 = service.promote({ memoryId: 'mem_h2', kind: 'hook', workspaceRoot: workspace });
    expect(h1.name).toBe('防复发：同名钩子');
    expect(h2.name).toBe('防复发：同名钩子（2）');
    expect(hooks.listOverview(workspace).hooks.filter((h) => h.name.startsWith('防复发：同名钩子'))).toHaveLength(2);
  });

  it('拒绝：不够门槛、类型不适用、项目经验缺工作区、已失效', () => {
    expect(() => service.promote({ memoryId: 'mem_low', kind: 'skill', workspaceRoot: workspace })).toThrow(/门槛/);
    expect(() => service.promote({ memoryId: 'mem_merged', kind: 'rule', workspaceRoot: workspace })).toThrow(/不适合/);
    expect(() => service.promote({ memoryId: 'mem_merged', kind: 'hook', workspaceRoot: workspace })).toThrow(/不适合/);
    entries.push(memory({ id: 'mem_orphan', projectId: 'gone' }));
    expect(() => service.promote({ memoryId: 'mem_orphan', kind: 'skill' })).toThrow(/工作区/);
    expect(() => service.promote({ memoryId: 'mem_old', kind: 'skill', workspaceRoot: workspace })).toThrow(/门槛/);
    expect(() => service.promote({ memoryId: 'missing', kind: 'skill', workspaceRoot: workspace })).toThrow();
    // 前提校准：失败没有写进任何处理记录
    expect(service.listCandidates().map((c) => c.memoryId).sort()).toEqual(['mem_1', 'mem_merged', 'mem_orphan']);
  });

  it('草稿不把记忆里的凭证原样写进技能、规则或钩子', () => {
    const drafts = buildPromotionDrafts(memory({
      summary: '调用时带上 Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345',
      body: 'API_TOKEN=supersecretvalue123 不要写进代码', triggerCondition: '用 sk-proj-ABCDEFGHIJKLMNOPQRST 调接口时',
    }));
    for (const draft of drafts) {
      const text = `${draft.name}\n${draft.description}\n${draft.body}`;
      expect(text, draft.kind).not.toContain('abcdefghijklmnopqrstuvwxyz012345');
      expect(text, draft.kind).not.toContain('supersecretvalue123');
      expect(text, draft.kind).not.toContain('sk-proj-ABCDEFGHIJKLMNOPQRST');
      expect(text, draft.kind).toContain('[REDACTED');
    }
  });

  it('每条只提醒一次；不再提醒后从候选里消失', () => {
    expect(service.takeNewNotice()).toEqual({ newCount: 2, totalCount: 2 });
    expect(service.takeNewNotice()).toEqual({ newCount: 0, totalCount: 2 });
    entries.push(memory({ id: 'mem_new', hitCount: 5 }));
    expect(service.takeNewNotice()).toEqual({ newCount: 1, totalCount: 3 });
    service.dismiss('mem_new');
    expect(service.listCandidates().map((c) => c.memoryId)).not.toContain('mem_new');
    expect(service.takeNewNotice()).toEqual({ newCount: 0, totalCount: 2 });
    expect(JSON.stringify(state.get(PROMOTION_STATE_KEY))).toContain('dismissed');
  });
});
