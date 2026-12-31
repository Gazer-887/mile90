import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CollaborationLibrary } from '../../src/core/collaboration-library.js';
import { SkillRegistry } from '../../src/core/skills/skill-registry.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { AgentProfileStore, builtinSubagentProfiles } from '../../src/core/subagent/index.js';
import type { SkillsConfig } from '../../src/shared/contracts.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'jsll-slug-rename-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('F-06 安全重命名（子智能体档案 & 技能）', () => {
  it('CollaborationLibrary 重命名已有子智能体 slug 时迁移磁盘文件、保留 assetId、校验冲突并联动更新团队模板', () => {
    const dataDir = makeTempDir('jsll-collab-');
    const storageDir = path.join(dataDir, 'storage');
    fs.mkdirSync(storageDir, { recursive: true });
    const storage = new SqliteStorage({
      dataDir: storageDir,
      dbPath: path.join(storageDir, 'test.db'),
    });
    const profiles = new AgentProfileStore({ dataDir });
    const library = new CollaborationLibrary(storage, profiles, builtinSubagentProfiles());
    library.initialize();

    try {
      const first = library.saveProfile({
        slug: 'alpha-reviewer',
        name: 'Alpha 审查员',
        description: '负责代码审查',
        systemPrompt: '你是审查员',
        scope: 'global',
      });
      library.saveProfile({
        slug: 'beta-tester',
        name: 'Beta 测试员',
        description: '负责测试',
        systemPrompt: '你是测试员',
        scope: 'global',
      });

      const team = storage.saveTeamTemplate({
        name: '测试团队',
        members: [
          {
            name: 'Alpha',
            role: 'verifier',
            profileId: 'alpha-reviewer',
            modelId: null,
            duty: '审查',
            enableWrite: false,
            enableMcp: false,
            enableSubagent: false,
            workspaceMode: 'inherit',
            brief: null,
          },
        ],
      });

      // 冲突拦截
      expect(() =>
        library.saveProfile({
          assetId: first.assetId,
          slug: 'beta-tester',
          name: 'Alpha 审查员',
          description: '负责代码审查',
          systemPrompt: '你是审查员',
          scope: 'global',
        }),
      ).toThrow(/占用/);

      // 安全重命名
      const renamed = library.saveProfile({
        assetId: first.assetId,
        slug: 'alpha-v2',
        name: 'Alpha 审查员 V2',
        description: '负责代码审查 V2',
        systemPrompt: '你是审查员 V2',
        scope: 'global',
      });

      expect(renamed.assetId).toBe(first.assetId);
      expect(renamed.slug).toBe('alpha-v2');
      expect(fs.existsSync(path.join(dataDir, 'agents', 'alpha-reviewer.md'))).toBe(false);
      expect(fs.existsSync(path.join(dataDir, 'agents', 'alpha-v2.md'))).toBe(true);

      const updatedTeam = storage.getTeamTemplate(team.id);
      expect(updatedTeam?.members[0]?.profileId).toBe('alpha-v2');

      // 首尾空白等价重命名：不得把刚写好的同文件误删；含大写字母应明确校验拦截
      expect(() =>
        library.saveProfile({
          assetId: first.assetId,
          slug: 'Alpha-V2',
          name: '非法大写标识',
          description: '校验大写拦截',
          systemPrompt: '你是审查员 V2',
          scope: 'global',
        }),
      ).toThrow(/小写字母/);

      const sameTrimmed = library.saveProfile({
        assetId: first.assetId,
        slug: ' alpha-v2 ',
        name: 'Alpha 审查员 V2 空白回归',
        description: '负责代码审查 V2 空白等价',
        systemPrompt: '你是审查员 V2',
        scope: 'global',
      });
      expect(sameTrimmed.assetId).toBe(first.assetId);
      expect(sameTrimmed.slug).toBe('alpha-v2');
      const afterDiskFiles = fs
        .readdirSync(path.join(dataDir, 'agents'))
        .filter((name) => name.toLowerCase() === 'alpha-v2.md');
      expect(afterDiskFiles.length).toBe(1);
    } finally {
      storage.close();
    }
  });

  it('SkillRegistry 传入 originalSlug 时安全迁移目录、校验冲突并同步 disabledSkillIds', () => {
    const dataDir = makeTempDir('jsll-skill-');
    let config: SkillsConfig = {
      disabledSkillIds: ['global:old-skill'],
      enabledMountedSkillIds: [],
      disabledRuleIds: [],
      autoDiscoverExternal: {
        projectAgents: true,
        projectClaude: true,
        projectCursorRules: true,
        globalAgents: true,
      },
      mounts: [],
    };
    const registry = new SkillRegistry({
      dataDir,
      loadConfig: () => config,
      saveConfig: (next) => {
        config = next;
      },
    });

    registry.saveSkill({
      slug: 'old-skill',
      name: '旧技能',
      description: '旧描述',
      body: '旧正文',
      scope: 'global',
    });
    fs.mkdirSync(path.join(dataDir, 'skills', 'old-skill', 'scripts'), { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, 'skills', 'old-skill', 'scripts', 'helper.txt'),
      'keep-me',
      'utf8',
    );

    registry.saveSkill({
      slug: 'taken-skill',
      name: '占位技能',
      description: '占位',
      body: '占位',
      scope: 'global',
    });

    expect(() =>
      registry.saveSkill({
        originalSlug: 'old-skill',
        slug: 'taken-skill',
        name: '重命名失败',
        description: '描述',
        body: '正文',
        scope: 'global',
      }),
    ).toThrow(/已存在/);

    const renamed = registry.saveSkill({
      originalSlug: 'old-skill',
      slug: 'new-skill',
      name: '新技能',
      description: '新描述',
      body: '新正文',
      scope: 'global',
    });

    expect(renamed.slug).toBe('new-skill');
    expect(fs.existsSync(path.join(dataDir, 'skills', 'old-skill'))).toBe(false);
    expect(fs.existsSync(path.join(dataDir, 'skills', 'new-skill', 'SKILL.md'))).toBe(true);
    expect(
      fs.readFileSync(path.join(dataDir, 'skills', 'new-skill', 'scripts', 'helper.txt'), 'utf8'),
    ).toBe('keep-me');
    expect(config.disabledSkillIds).toEqual(['global:new-skill']);
  });
});
