import assert from 'node:assert/strict';
import { afterAll, test } from 'vitest';
import { CollaborationLibrary } from '../../src/core/collaboration-library.js';
import { disposeWin32HandleWorker } from '../../src/core/security/index.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { AgentProfileStore } from '../../src/core/subagent/agent-profile-store.js';
import { teamReferencesProfile } from '../../src/shared/collaboration-reference.js';
import type { TeamTemplateMember } from '../../src/shared/contracts.js';
import { createIsolatedTestContext } from './test-helpers.js';

afterAll(() => {
  disposeWin32HandleWorker();
});

function seat(
  name: string,
  profileId: string | null,
  duty: string | null,
  role: TeamTemplateMember['role'] = 'executor',
): TeamTemplateMember {
  return {
    name,
    role,
    profileId,
    duty,
    modelId: null,
    enableWrite: role === 'executor',
    enableMcp: false,
    enableSubagent: false,
    workspaceMode: 'inherit',
    brief: null,
  };
}

function openLibrary(ctx: ReturnType<typeof createIsolatedTestContext>) {
  const storage = new SqliteStorage({ dataDir: ctx.dataDir, requireTestMarker: true });
  const profiles = new AgentProfileStore({ dataDir: ctx.dataDir });
  const library = new CollaborationLibrary(storage, profiles, []);
  return { storage, profiles, library };
}

/** 建两个可被引用的全局档案，返回它们的 assetId（成员列里存的就是这个）。 */
function seedProfiles(library: CollaborationLibrary): { reviewer: string; writer: string } {
  const reviewer = library.saveProfile({
    slug: 'code-reviewer',
    name: '代码审查专员',
    description: '只读审查代码变更与边界缺陷',
    systemPrompt: '你是代码审查专员。',
    scope: 'global',
  });
  const writer = library.saveProfile({
    slug: 'doc-writer',
    name: '文档整理专员',
    description: '整理接口文档与使用说明',
    systemPrompt: '你是文档专员。',
    scope: 'global',
  });
  assert.ok(reviewer.assetId, '档案应当拿到稳定 assetId');
  assert.ok(writer.assetId, '档案应当拿到稳定 assetId');
  return { reviewer: reviewer.assetId, writer: writer.assetId };
}

test('反查结果与设置页消费的 catalog 队伍数据同源（真入口驱动 + 成对断言）', () => {
  const ctx = createIsolatedTestContext('jiushililu-team-backlink-');
  const { storage, library } = openLibrary(ctx);
  try {
    const { reviewer, writer } = seedProfiles(library);
    const reviewTeam = library.saveTeam({
      name: '研发复核',
      scope: { kind: 'global' },
      members: [seat('审查席', reviewer, '独立复核正确性与边界', 'verifier')],
    });
    const docTeam = library.saveTeam({
      name: '文档小队',
      scope: { kind: 'global' },
      members: [seat('整理席', writer, '依据素材完成初稿')],
    });

    // 真入口：渲染层「所属团队」吃的就是 catalog({all:true}).teams 这份数据，
    // 用同一份数据走同一条规则，结果必须与宿主反查一致——这是两份层之间那条缝的断言。
    const catalogTeams = library.catalog({ all: true }).teams;
    const drivenByCatalog = catalogTeams
      .filter((team) => teamReferencesProfile(team, [reviewer]) !== null)
      .map((team) => team.id);
    assert.deepEqual(drivenByCatalog, [reviewTeam.id]);
    assert.deepEqual(library.teamsReferencing(reviewer).map((item) => item.id), drivenByCatalog);

    assert.deepEqual(library.teamsReferencing(reviewer)[0]?.duties, ['独立复核正确性与边界']);
    // 成对：没引用它的队伍在两边都必须缺席（只测「查得到」等于没测）。
    assert.ok(!drivenByCatalog.includes(docTeam.id));
    assert.ok(!library.teamsReferencing(reviewer).some((item) => item.id === docTeam.id));

    // 反向再跑一遍：证明不是「谁查询都返回全部队伍」。
    const forWriter = library.teamsReferencing(writer);
    assert.deepEqual(forWriter.map((item) => item.id), [docTeam.id]);
    assert.ok(!forWriter.some((item) => item.id === reviewTeam.id));

    // 用 slug 反查也命中按 assetId 引用的队伍：这是 core 的标识展开（索引 + 内置），不是判定规则本身。
    assert.deepEqual(library.teamsReferencing('code-reviewer').map((item) => item.id), [reviewTeam.id]);
    // 未登记的值不得凭空命中任何队伍。
    assert.deepEqual(library.teamsReferencing('agent-does-not-exist'), []);
  } finally {
    storage.close();
    ctx.cleanup();
  }
});

test('队伍真源合并：库里模板按原 scope 回传，内置预设也参与反查', () => {
  const ctx = createIsolatedTestContext('jiushililu-team-backlink-legacy-');
  const { storage, library } = openLibrary(ctx);
  try {
    const { reviewer } = seedProfiles(library);
    const project = storage.createProject({ name: '九十里路', rootPath: ctx.workspaceDir });
    // 历史行：成员列存的是 slug（调用入口写 `profile.assetId ?? profile.slug`，缺 assetId 时就是 slug）。
    const legacyTeam = storage.saveTeamTemplate({
      name: '历史验收组',
      scope: { kind: 'projects', projectIds: [project.id] },
      members: [seat('审查席', 'code-reviewer', '验收前独立复核', 'verifier')],
    });

    const references = library.teamsReferencing(reviewer);
    assert.deepEqual(references.map((item) => item.id), [legacyTeam.id]);
    assert.deepEqual(references[0]?.scope, { kind: 'projects', projectIds: [project.id] });

    // 内置预设不落库，但确实在引用内置档案：反查得把它们算上。
    const builtinCreative = library.teamsReferencing('builtin:writer');
    assert.ok(builtinCreative.some((item) => item.id === 'builtin:creative'));
    // 成对：没有引用 writer 的内置队伍不能跟着出现。
    assert.ok(!builtinCreative.some((item) => item.id === 'builtin:engineering'));
  } finally {
    storage.close();
    ctx.cleanup();
  }
});

test('反查是纯读：只走 ensureIndexed，不扫盘也不回写索引', () => {
  const ctx = createIsolatedTestContext('jiushililu-team-backlink-readonly-');
  const { storage, profiles, library } = openLibrary(ctx);
  try {
    const { reviewer } = seedProfiles(library);
    library.initialize();
    const before = storage.listCollaborationProfiles().map((item) => item.slug).sort();

    // 绕过 library 直接在磁盘上新增一份档案：只有扫盘（discoverProfiles）才会把它登记进索引。
    profiles.saveProfile({
      slug: 'late-joiner',
      name: '迟到专员',
      description: '运行中手工放进目录的档案',
      systemPrompt: '你是迟到专员。',
      scope: 'global',
    });

    assert.deepEqual(library.teamsReferencing(reviewer), []);
    const after = storage.listCollaborationProfiles().map((item) => item.slug).sort();
    // 成对断言的第一半：读路径一行都没多写。
    assert.deepEqual(after, before);

    // 前提校准：同一份磁盘内容走 catalog（ensureIndexed → discoverProfiles）确实会多登记一行。
    // 没有这一半，上面那条「没变化」可能只是样本本来就不会被发现。
    const fresh = new CollaborationLibrary(storage, profiles, []);
    fresh.catalog({ all: true });
    const viaCatalog = storage.listCollaborationProfiles().map((item) => item.slug);
    assert.ok(viaCatalog.includes('late-joiner'), 'catalog 应当扫到手工放进目录的档案');
    assert.equal(viaCatalog.length, before.length + 1);
  } finally {
    storage.close();
    ctx.cleanup();
  }
});
