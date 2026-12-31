import assert from 'node:assert/strict';
import { test } from 'vitest';
import { runSubagentTool, type SubagentToolPorts } from '../../src/core/tools/subagent-tools.js';

test('独立派活按会话列出稳定档案并透传档案和模型', async () => {
  let received: unknown;
  const ports = {
    canUseSubagentTool: () => true,
    listProfilesForSession: (sessionId: string) => [{
      assetId: 'profile-1', slug: 'reviewer', name: sessionId, scope: 'project',
      description: '负责审查', systemPrompt: '完整系统指令', tags: ['只读'],
      enableWrite: false, enableMcp: false, workspaceMode: 'inherit', modelId: 'm',
    }],
    listProfiles: () => { throw new Error('不应退回旧目录'); },
    listRuns: () => [],
    runSubagent: async (input: unknown) => {
      received = input;
      return { ok: true, childSessionId: 'child', output: '完成' };
    },
  } as unknown as SubagentToolPorts;
  const context = { sessionId: 'main', turnId: 'turn', callId: 'call' };
  const listed = await runSubagentTool(ports, { action: 'list' }, context);
  // 用当前会话 ID 作为名称，证明档案列表按会话取档。
  assert.deepEqual(listed, {
    ok: true,
    profiles: [{
      id: 'profile-1', slug: 'reviewer', name: 'main', scope: 'project',
      description: '负责审查', tags: ['只读'], enableWrite: false, enableMcp: false,
      workspaceMode: 'inherit', modelId: 'm',
    }],
    runs: [],
  });
  await runSubagentTool(ports, { task: '检查', profileId: 'profile-1', providerId: 'p', modelId: 'm' }, context);
  assert.equal((received as { profileId: string }).profileId, 'profile-1');
  assert.deepEqual((received as { model: unknown }).model, { providerId: 'p', modelId: 'm' });
});
