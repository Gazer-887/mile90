import assert from 'node:assert/strict';
import { afterAll, test } from 'vitest';
import { MemoryService } from '../../src/core/memory/index.js';
import type {
  ProviderPort,
  ProviderStreamChunk,
  ProviderTurnRequest,
} from '../../src/core/ports.js';
import { disposeWin32HandleWorker } from '../../src/core/security/index.js';
import { SessionService } from '../../src/core/session-service.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import type { MemoryEvent } from '../../src/shared/contracts.js';
import { MutableClock, createIsolatedTestContext } from './test-helpers.js';

afterAll(() => {
  disposeWin32HandleWorker();
});

function createCapturingProvider(options?: {
  onTurn?: (req: ProviderTurnRequest) => Promise<string> | string;
}): {
  provider: ProviderPort;
  requests: ProviderTurnRequest[];
} {
  const requests: ProviderTurnRequest[] = [];
  const provider: ProviderPort = {
    name: 'memory-canary-provider',
    async *streamTurn(req): AsyncIterable<ProviderStreamChunk> {
      requests.push(req);
      const reply = options?.onTurn ? await options.onTurn(req) : '收到。';
      yield { type: 'text-delta', delta: reply };
      yield { type: 'finish', finishReason: 'stop' };
    },
  };
  return { provider, requests };
}

test('出站请求金丝雀：前缀缓存稳定性、撤回/禁用/作用域收窄/核心人格修改后下轮即刻失效', async () => {
  const ctx = createIsolatedTestContext('jsll-mem-canary-');
  const clock = new MutableClock();
  const storage = new SqliteStorage({
    dataDir: ctx.dataDir,
    workspaceRoots: [ctx.workspaceDir],
    requireTestMarker: true,
    clock,
  });
  try {
    const projectA = storage.createProject({ name: 'PA', rootPath: ctx.workspaceDir });
    const mainSession = storage.createSession({
      projectId: projectA.id,
      title: '主会话金丝雀',
      workspaceRoot: ctx.workspaceDir,
      permissionMode: 'full',
    });
    storage.saveProviderConfig({
      id: 'deepseek',
      name: 'DeepSeek',
      protocol: 'anthropic',
      baseUrl: 'https://api.deepseek.com/anthropic',
      defaultModelId: 'deepseek-chat',
    });

    const memory = new MemoryService({ storage, clock });
    const profTone = memory.saveProfile({
      category: 'tone',
      scope: 'global',
      label: '回答风格',
      value: 'CANARY_TONE_CONCISE',
    });
    const profPersona = memory.saveProfile({
      category: 'companion',
      scope: 'global',
      label: '搭档设定',
      value: 'CANARY_PERSONA_V1',
    });
    const fact1 = memory.saveEntry({
      projectId: projectA.id,
      scope: 'project',
      layer: 'fact',
      title: '构建工具',
      summary: 'CANARY_FACT_VITE',
      tags: ['build'],
    });
    const exp1 = memory.saveEntry({
      projectId: projectA.id,
      scope: 'project',
      layer: 'playbook',
      title: '迁移验证',
      summary: 'CANARY_PLAYBOOK_MIGRATION',
      triggerCondition: '运行 migration 验证',
      tags: ['migration'],
    });

    const { provider, requests } = createCapturingProvider();
    const service = new SessionService({
      storage,
      providerPort: provider,
      clock,
      memory: memory.asTurnHooks(),
    });

    // Turn 1：包含静态画像 + 稳定事实，与动态经验尾块
    await service.send({
      sessionId: mainSession.id,
      text: '怎么跑 migration 验证？',
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    const req1System = requests[0]!.messages
      .filter((m) => m.role === 'system')
      .map((m) => String(m.content))
      .join('\n');
    const req1NonSystem = requests[0]!.messages.filter((m) => m.role !== 'system');
    assert.ok(req1System.includes('CANARY_TONE_CONCISE'));
    assert.ok(req1System.includes('CANARY_PERSONA_V1'));
    assert.ok(req1System.includes('CANARY_FACT_VITE'));
    assert.ok(!req1System.includes('CANARY_PLAYBOOK_MIGRATION'));
    assert.ok(req1NonSystem.some((m) => String(m.content).includes('CANARY_PLAYBOOK_MIGRATION')));

    // Turn 2：常规新增一条 fact，不得中途修改已有会话的静态前缀缓存
    memory.saveEntry({
      projectId: projectA.id,
      scope: 'project',
      layer: 'fact',
      title: '新增日常事实',
      summary: 'CANARY_NEW_ROUTINE_FACT',
    });
    await service.send({
      sessionId: mainSession.id,
      text: '继续下一个问题',
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    const req2System = requests[1]!.messages
      .filter((m) => m.role === 'system')
      .map((m) => String(m.content))
      .join('\n');
    assert.equal(req2System, req1System);

    // Turn 3：撤回 exp1 与 fact1 + 禁用 profTone -> 下一次请求必须立即失效！
    memory.revokeMemory({ id: exp1.id });
    memory.revokeMemory({ id: fact1.id });
    memory.toggleProfile({ id: profTone.id, enabled: false });

    await service.send({
      sessionId: mainSession.id,
      text: '再查一次 migration 验证',
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    const req3AllText = requests[2]!.messages.map((m) => String(m.content)).join('\n');
    const req3LatestTailAndUser = requests[2]!.messages
      .slice(-2)
      .map((m) => String(m.content))
      .join('\n');
    const req3System = requests[2]!.messages
      .filter((m) => m.role === 'system')
      .map((m) => String(m.content))
      .join('\n');
    assert.ok(!req3System.includes('CANARY_TONE_CONCISE'));
    assert.ok(!req3System.includes('CANARY_FACT_VITE'));
    assert.ok(!req3LatestTailAndUser.includes('CANARY_PLAYBOOK_MIGRATION'));
    assert.ok(req3AllText.includes('CANARY_PERSONA_V1'));

    // Turn 4：修改核心人格 companion -> 下一次请求立即重算生效
    memory.saveProfile({
      id: profPersona.id,
      category: 'companion',
      scope: 'global',
      label: '搭档设定',
      value: 'CANARY_PERSONA_V2',
    });
    await service.send({
      sessionId: mainSession.id,
      text: '查看最新设定',
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    const req4System = requests[3]!.messages
      .filter((m) => m.role === 'system')
      .map((m) => String(m.content))
      .join('\n');
    assert.ok(req4System.includes('CANARY_PERSONA_V2'));
    assert.ok(!req4System.includes('CANARY_PERSONA_V1'));

    // 侧边会话与子代理会话严格隔离：不注入任何记忆前缀或尾块
    const sideSession = service.createSideSession({ parentSessionId: mainSession.id, question: '隔离支线' });
    await service.send({
      sessionId: sideSession.id,
      text: '侧边问个问题',
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    const sideAllText = requests[4]!.messages.map((m) => String(m.content)).join('\n');
    assert.ok(!sideAllText.includes('CANARY_PERSONA_V2'));
    assert.ok(!sideAllText.includes('长期用户画像'));
  } finally {
    storage.close();
    ctx.cleanup();
  }
});

test('情感经历严格话题门控：纯技术开发请求 0 条注入，个人/情感话题至多 2 条', () => {
  const ctx = createIsolatedTestContext('jsll-mem-episode-gate-');
  const clock = new MutableClock();
  const storage = new SqliteStorage({
    dataDir: ctx.dataDir,
    workspaceRoots: [ctx.workspaceDir],
    requireTestMarker: true,
    clock,
  });
  try {
    const s1 = storage.createSession({ title: '主会话', workspaceRoot: ctx.workspaceDir });
    const memory = new MemoryService({ storage, clock });

    for (let i = 1; i <= 3; i += 1) {
      memory.saveEntry({
        scope: 'global',
        layer: 'episode',
        title: `一起熬夜的记忆 ${i}`,
        summary: `CANARY_EPISODE_${i}：那天一起熬夜调试到凌晨后吃夜宵。`,
        tags: ['熬夜', '一起'],
        emotion: 'warm',
        intensity: i + 2,
        occurredOn: `2026-11-0${i}`,
      });
    }

    // 纯技术请求：绝对注入 0 条 episode
    const techTail = memory.buildDynamicTail({
      session: s1,
      userText: '请帮我修复 TypeScript 编译报错和 SQLite migration 索引问题',
      isFirstTurn: false,
    });
    assert.equal(techTail, null);

    // 个人状态/共同经历话题：至多注入 2 条 episode
    const personalTail = memory.buildDynamicTail({
      session: s1,
      userText: '今天好累啊，还记得我们以前一起熬夜的时候吗？',
      isFirstTurn: false,
    });
    assert.ok(personalTail !== null);
    const matches = personalTail.match(/CANARY_EPISODE_/g) ?? [];
    assert.ok(matches.length >= 1 && matches.length <= 2);
  } finally {
    storage.close();
    ctx.cleanup();
  }
});

test('迟到后台复盘写回拦截（revoked_during_flight）、短期心境 TTL 与事件脱敏', async () => {
  const ctx = createIsolatedTestContext('jsll-mem-inflight-');
  const clock = new MutableClock();
  const storage = new SqliteStorage({
    dataDir: ctx.dataDir,
    workspaceRoots: [ctx.workspaceDir],
    requireTestMarker: true,
    clock,
  });
  try {
    const project = storage.createProject({ name: '飞行拦截', rootPath: ctx.workspaceDir });
    const s1 = storage.createSession({ title: '飞行拦截测试', workspaceRoot: ctx.workspaceDir, projectId: project.id });
    const turn = storage.createTurn({
      id: 'turn_flight_1',
      sessionId: s1.id,
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
    });
    storage.upsertMessage({
      id: 'msg_f1',
      sessionId: s1.id,
      turnId: turn.id,
      role: 'user',
      content: '今天真的有点崩溃，C:\\Users\\Secret\\app.ts 一直报这个错',
      status: 'completed',
    });

    let resolveModel!: (v: {
      text: string;
      usage: null;
      truncated: boolean;
      finishReason: string;
    }) => void;
    const events: MemoryEvent[] = [];

    const memory = new MemoryService({
      storage,
      clock,
      moodTtlMs: 20 * 60_000,
      isNetworkPreAuthorized: () => true,
      resolveModel: () => ({ providerId: 'deepseek', modelId: 'deepseek-chat' }),
      onEvent: (e) => events.push(e),
      completeOnceDetailed: () =>
        new Promise((resolve) => {
          resolveModel = resolve;
        }),
    });

    // 心境投影：内存中带 20 分钟 TTL，不落库
    memory.buildDynamicTail({
      session: s1,
      userText: '今天真的有点烦躁崩溃了',
      isFirstTurn: false,
    });
    assert.equal(memory.getMoodProjection().label, 'frustrated');
    clock.advanceMs(21 * 60_000);
    assert.equal(memory.getMoodProjection().label, null);

    // 启动异步深度复盘，在飞行途中撤回该轮次
    const distillPromise = memory.distillTurn({ sessionId: s1.id, turnId: turn.id });
    // 等待 completeOnceDetailed 被调用
    await new Promise((r) => setTimeout(r, 10));
    memory.revokeMemory({ turnId: turn.id, reason: '用户撤回本轮' });

    resolveModel({
      text: JSON.stringify([
        {
          layer: 'playbook',
          scope: 'project',
          title: '不应落库的迟到总结',
          summary: 'SHOULD_NOT_BE_WRITTEN',
          triggerCondition: '任何时候',
          tags: ['late'],
        },
      ]),
      usage: null,
      truncated: false,
      finishReason: 'stop',
    });

    const outcome = await distillPromise;
    assert.equal(outcome.status, 'skipped');
    assert.equal(outcome.reason, 'revoked_during_flight');
    assert.deepEqual(outcome.createdIds, []);
    assert.equal(memory.listEntries({ status: 'all' }).total, 0);

    // 脱敏检验：所有 journal 与 event 均不得包含真实宿主路径或记忆正文
    memory.saveEntry(
      {
        scope: 'project',
        layer: 'fact',
        title: '敏感路径验证',
        summary: 'SECRET_BODY_SHOULD_NOT_LEAK_IN_EVENT',
        sourceSnippet: 'F:\\SecretRepo\\keys.env',
      },
      { sessionId: s1.id, turnId: turn.id },
    );
    const serializedEvents = JSON.stringify(events);
    const serializedJournal = JSON.stringify(memory.listJournal());
    assert.ok(!serializedEvents.includes('SECRET_BODY_SHOULD_NOT_LEAK_IN_EVENT'));
    assert.ok(!serializedEvents.includes('C:\\Users\\Secret'));
    assert.ok(!serializedJournal.includes('F:\\SecretRepo'));
    assert.ok(!serializedJournal.includes('SECRET_BODY_SHOULD_NOT_LEAK_IN_EVENT'));
  } finally {
    storage.close();
    ctx.cleanup();
  }
});
