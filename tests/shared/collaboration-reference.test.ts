import assert from 'node:assert/strict';
import { expect, test } from 'vitest';
import { teamReferencesProfile } from '../../src/shared/collaboration-reference.js';
import type { TeamTemplate, TeamTemplateMember } from '../../src/shared/contracts.js';

function seat(profileId: string | null, duty: string | null): TeamTemplateMember {
  return {
    name: '席位',
    role: 'executor',
    profileId,
    duty,
    modelId: null,
    enableWrite: false,
    enableMcp: false,
    enableSubagent: false,
    workspaceMode: 'inherit',
    brief: null,
  };
}

function team(members: TeamTemplateMember[], archivedAt: string | null = null): TeamTemplate {
  return { id: 'team:fixture', name: '夹具队伍', members, defaultReadonly: false, createdAt: '', archivedAt };
}

test('assetId 命中返回职责，其它 id 命中不了（成对）', () => {
  const fixture = team([seat('agent-reviewer-1', '独立复核正确性与边界')]);
  const hit = teamReferencesProfile(fixture, 'agent-reviewer-1');
  assert.deepEqual(hit, { duties: ['独立复核正确性与边界'] });
  // 成对：不是「有 profileId 就算引用」，换个标识必须落空。
  expect(teamReferencesProfile(fixture, 'agent-writer-9')).toBeNull();
});

test('slug 命中同样算引用：历史行存的是 slug，不是稳定 assetId', () => {
  const fixture = team([seat('code-reviewer', '验收前独立复核')]);
  assert.deepEqual(teamReferencesProfile(fixture, 'code-reviewer'), { duties: ['验收前独立复核'] });
  // 成对：同一支队伍换 stable id 查不得命中——证明命中来自 profileId 本身，不是无条件返回。
  expect(teamReferencesProfile(fixture, 'agent-reviewer-1')).toBeNull();
});

test('内置预设的 builtin: 标识算引用，别的内置专员不算（成对）', () => {
  const fixture = team([seat('builtin:writer', '依据素材完成初稿')]);
  assert.deepEqual(teamReferencesProfile(fixture, 'builtin:writer'), { duties: ['依据素材完成初稿'] });
  expect(teamReferencesProfile(fixture, 'builtin:feature-engineer')).toBeNull();
});

test('已归档的队伍不算引用；同一支队伍未归档时照常命中（成对）', () => {
  const active = team([seat('agent-reviewer-1', '复核')]);
  const retired = team([seat('agent-reviewer-1', '复核')], '2026-11-01T00:00:00.000Z');
  expect(teamReferencesProfile(active, 'agent-reviewer-1')).not.toBeNull();
  // 成对：同一份成员、只改归档时间就必须落空——排除的是「归档」这一条件本身。
  expect(teamReferencesProfile(retired, 'agent-reviewer-1')).toBeNull();
});

test('空结果：没引用、没成员、传空标识集合都返回 null；多个标识任一命中即算并去重职责', () => {
  expect(teamReferencesProfile(team([seat('agent-writer-9', '写作')]), 'agent-reviewer-1')).toBeNull();
  expect(teamReferencesProfile(team([]), 'agent-reviewer-1')).toBeNull();
  expect(teamReferencesProfile(team([seat('agent-reviewer-1', '复核')]), [])).toBeNull();

  // 一组标识（assetId + slug）任一命中就算：两个席位分别用两种标识引用同一档案时，职责合并去重。
  const mixed = team([seat('agent-reviewer-1', '复核'), seat('code-reviewer', '复核'), seat('code-reviewer', null)]);
  assert.deepEqual(teamReferencesProfile(mixed, ['agent-reviewer-1', 'code-reviewer']), { duties: ['复核'] });
  // 没写职责的席位不伪造文案：duties 为空数组，而不是塞个占位符。
  assert.deepEqual(teamReferencesProfile(team([seat('code-reviewer', null)]), 'code-reviewer'), { duties: [] });
});
