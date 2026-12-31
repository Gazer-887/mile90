import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildContextXraySnapshot,
  CONTEXT_BLOCKS_KEY_PREFIX,
  CONTEXT_XRAY_KEY_PREFIX,
  readContextXraySnapshot,
} from '../../src/core/context-xray.js';
import {
  buildEnvironmentAndInstructionParts,
  SessionService,
  type TurnToolDescription,
} from '../../src/core/session-service.js';
import type { RuleRegistry } from '../../src/core/skills/rule-registry.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { setContextBlockInputSchema } from '../../src/host/ipc-schemas.js';

/**
 * 上下文透视镜（M6-5 第 2 项）：记录上一轮真实注入、按层估算、本会话屏蔽。
 * 每条屏蔽断言都与「未屏蔽时确实注入了」成对出现，并以供应商实际收到的消息为准。
 */
const STATIC_MEMORY = 'STATIC-MEMORY-MARKER：用户偏好中文回复，常用 Windows。'.repeat(3);
const TAIL_MEMORY = 'TAIL-MEMORY-MARKER：上次在 src/lib/a.ts 里修过空指针。'.repeat(3);
const RULE_BODY = 'TS-RULE-MARKER：TypeScript 文件一律使用严格模式并补齐类型。'.repeat(3);

describe('上下文透视镜', () => {
  let root: string;
  let workspace: string;
  let storage: SqliteStorage;
  let received: Array<Array<{ role: string; content: unknown }>>;
  let service: SessionService;
  let tailStarts: number[];
  const tools: TurnToolDescription[] = [
    { name: 'read_file', description: '读取文件', parameters: { type: 'object', properties: { path: { type: 'string' } } }, serverName: null },
    { name: 'mcp_docs_search', description: '搜索文档', parameters: { type: 'object' }, serverName: 'docs' },
  ];

  beforeEach(() => {
    root = mkdtempSync(join(process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Temp') : tmpdir(), 'jiushililu-xray-'));
    workspace = join(root, 'workspace');
    mkdirSync(workspace);
    storage = new SqliteStorage({ dataDir: join(root, 'data') });
    received = [];
    tailStarts = [];
    const ruleRegistry = {
      listRulesWithBodies: () => [{
        entry: {
          id: 'project:rules/ts.md', name: 'TS 规则', source: 'project', filePath: join(root, 'rules', 'ts.md'),
          alwaysApply: false, globs: ['src/**/*.ts'], enabled: true, readonly: false, preview: '',
        },
        body: RULE_BODY,
      }],
    } as unknown as RuleRegistry;
    service = new SessionService({
      storage,
      ruleRegistry,
      memory: { buildStaticPrefix: () => STATIC_MEMORY, buildDynamicTail: () => TAIL_MEMORY },
      describeTurnTools: () => tools,
      providerPort: {
        name: 'test',
        async *streamTurn(req) {
          received.push(req.messages.map((m) => ({ role: m.role, content: m.content })));
          tailStarts.push(req.turnTailStart!);
          yield { type: 'text-delta', delta: '好的' };
        },
      },
    });
  });

  afterEach(() => {
    storage.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 4 });
  });

  const lastPayload = () => JSON.stringify(received[received.length - 1]);

  it('权限档位变化只落进动态尾部，已发送的静态系统前缀逐字节相等', async () => {
    const session = service.createSession({ workspaceRoot: workspace, permissionMode: 'ask' });
    await service.send({ sessionId: session.id, text: '第一次检查' });
    service.setPermissionMode(session.id, 'readOnly');
    await service.send({ sessionId: session.id, text: '第二次检查' });
    const [first, second] = received;
    const staticEnd = tailStarts[0]!;
    expect(staticEnd).toBeGreaterThan(0);
    expect(JSON.stringify(first!.slice(0, staticEnd))).toBe(JSON.stringify(second!.slice(0, staticEnd)));
    expect(first?.[staticEnd]?.content).toBe('本轮权限模式：ask');
    expect(second?.[tailStarts[1]!]?.content).toBe('本轮权限模式：readOnly');
    expect(service.getContextXray(session.id).items.find((item) => item.key === 'system.permission-mode'))
      .toMatchObject({ layer: 'system', affectsPrefixCache: false });
  });

  it('未发消息时为空快照；发一轮后按层列出真实注入，合计等于各项之和', async () => {
    const session = service.createSession({ workspaceRoot: workspace, title: '透视镜', permissionMode: 'ask' });
    expect(service.getContextXray(session.id)).toMatchObject({ turnId: null, items: [], totalTokens: 0 });
    const sent = await service.send({ sessionId: session.id, text: '请检查 src/lib/a.ts 的写法' });
    const snapshot = service.getContextXray(session.id);
    expect(snapshot.turnId).toBe(sent.turn.id);
    const keys = snapshot.items.map((item) => item.key);
    for (const key of ['system.genui', 'environment.summary', 'memory.static', 'rule.dynamic:project:rules/ts.md',
      'memory.tail', 'input.user', 'tools.builtin', 'mcp:docs']) {
      expect(keys, key).toContain(key);
    }
    expect(snapshot.totalTokens).toBe(snapshot.items.reduce((sum, item) => sum + item.tokens, 0));
    expect(snapshot.items.every((item) => item.tokens > 0)).toBe(true);
    const byKey = Object.fromEntries(snapshot.items.map((item) => [item.key, item]));
    expect(byKey['memory.static']).toMatchObject({ blockable: true, affectsPrefixCache: true, settingsSection: 'agents-memory' });
    expect(byKey['memory.tail']).toMatchObject({ blockable: true, affectsPrefixCache: false });
    expect(byKey['environment.summary']).toMatchObject({ blockable: false });
    expect(byKey['mcp:docs']).toMatchObject({ layer: 'mcp', blockable: false, settingsSection: 'agents-mcp' });
    // 透视镜本身不进入发给模型的内容（不破坏前缀缓存）
    expect(lastPayload()).not.toContain('contextXray');
    expect(lastPayload()).not.toContain('透视');
  });

  it('屏蔽三类可选层：下一轮供应商确实收不到，取消屏蔽后恢复；屏蔽只影响本会话', async () => {
    const session = service.createSession({ workspaceRoot: workspace, title: '屏蔽', permissionMode: 'ask' });
    const other = service.createSession({ workspaceRoot: workspace, title: '旁路会话', permissionMode: 'ask' });
    await service.send({ sessionId: session.id, text: '先看 src/lib/a.ts' });
    // 前提校准：未屏蔽时三类内容都真实送达
    for (const marker of ['STATIC-MEMORY-MARKER', 'TAIL-MEMORY-MARKER', 'TS-RULE-MARKER']) expect(lastPayload()).toContain(marker);

    for (const key of ['memory.static', 'memory.tail', 'rule.dynamic:project:rules/ts.md']) {
      service.setContextBlock({ sessionId: session.id, key, blocked: true });
    }
    await service.send({ sessionId: session.id, text: '再看 src/lib/a.ts' });
    for (const marker of ['STATIC-MEMORY-MARKER', 'TAIL-MEMORY-MARKER', 'TS-RULE-MARKER']) expect(lastPayload()).not.toContain(marker);
    const blocked = service.getContextXray(session.id);
    for (const key of ['memory.static', 'memory.tail', 'rule.dynamic:project:rules/ts.md']) {
      expect(blocked.items.find((item) => item.key === key), key).toMatchObject({ injected: false, blocked: true, tokens: 0 });
    }

    await service.send({ sessionId: other.id, text: '旁路也看 src/lib/a.ts' });
    expect(lastPayload()).toContain('STATIC-MEMORY-MARKER');
    expect(lastPayload()).toContain('TS-RULE-MARKER');

    service.setContextBlock({ sessionId: session.id, key: 'memory.static', blocked: false });
    await service.send({ sessionId: session.id, text: '第三次看 src/lib/a.ts' });
    expect(lastPayload()).toContain('STATIC-MEMORY-MARKER');
    expect(lastPayload()).not.toContain('TAIL-MEMORY-MARKER');
  });

  it('系统必需层不能屏蔽；入参校验拒绝越界键与多余字段', () => {
    const session = service.createSession({ workspaceRoot: workspace, title: '校验', permissionMode: 'ask' });
    for (const key of ['environment.summary', 'system.genui', 'input.user', 'tools.builtin', 'mcp:docs']) {
      expect(() => service.setContextBlock({ sessionId: session.id, key, blocked: true }), key).toThrow(/系统必需/);
      expect(setContextBlockInputSchema.safeParse({ sessionId: session.id, key, blocked: true }).success, key).toBe(false);
    }
    expect(setContextBlockInputSchema.safeParse({ sessionId: session.id, key: 'memory.static', blocked: true }).success).toBe(true);
    expect(setContextBlockInputSchema.safeParse({ sessionId: session.id, key: 'memory.static', blocked: true, extra: 1 }).success).toBe(false);
    expect(() => service.getContextXray('missing-session')).toThrow();
  });

  it('透视镜记录失败不影响本轮对话', async () => {
    const session = service.createSession({ workspaceRoot: workspace, title: '记录失败', permissionMode: 'ask' });
    const original = storage.setAppState.bind(storage);
    storage.setAppState = (key: string, value: unknown) => {
      if (key.startsWith(CONTEXT_XRAY_KEY_PREFIX)) throw new Error('模拟写入失败');
      original(key, value);
    };
    try {
      const sent = await service.send({ sessionId: session.id, text: '你好' });
      expect(sent.assistantMessage?.content).toBe('好的');
      expect(sent.turn.status).toBe('completed');
      expect(service.getContextXray(session.id).turnId).toBeNull();
    } finally {
      storage.setAppState = original;
    }
  });

  it('已屏蔽但上一轮没出现的规则也列出，便于取消；屏蔽名单有上限且如实报错', async () => {
    const session = service.createSession({ workspaceRoot: workspace, title: '列出屏蔽', permissionMode: 'ask' });
    service.setContextBlock({ sessionId: session.id, key: 'rule.dynamic:project:rules/ts.md', blocked: true });
    await service.send({ sessionId: session.id, text: '这轮不提任何文件' });
    expect(lastPayload()).not.toContain('TS-RULE-MARKER');
    const listed = service.getContextXray(session.id).items.find((item) => item.key === 'rule.dynamic:project:rules/ts.md');
    expect(listed).toMatchObject({ blocked: true, injected: false, blockable: true });
    for (let i = 0; i < 63; i += 1) service.setContextBlock({ sessionId: session.id, key: `rule.dynamic:extra-${i}`, blocked: true });
    expect(() => service.setContextBlock({ sessionId: session.id, key: 'memory.tail', blocked: true })).toThrow(/最多屏蔽/);
    // 前提校准：取消一项后又能再屏蔽
    service.setContextBlock({ sessionId: session.id, key: 'rule.dynamic:extra-0', blocked: false });
    expect(service.setContextBlock({ sessionId: session.id, key: 'memory.tail', blocked: true }).blockedKeys).toContain('memory.tail');
  });

  it('损坏的存档不影响读取；屏蔽名单只保留合法键', () => {
    const session = service.createSession({ workspaceRoot: workspace, title: '损坏', permissionMode: 'ask' });
    storage.setAppState(`${CONTEXT_XRAY_KEY_PREFIX}${session.id}`, { sessionId: 'other', items: 'bad' });
    storage.setAppState(`${CONTEXT_BLOCKS_KEY_PREFIX}${session.id}`, ['memory.tail', 'environment.summary', 42, 'memory.tail']);
    const snapshot = readContextXraySnapshot(storage, session.id);
    expect(snapshot.items).toEqual([]);
    expect(snapshot.blockedKeys).toEqual(['memory.tail']);
  });

  it('环境与指令的分段拼回去与发给模型的整段逐字一致', () => {
    const ruleRegistry = {
      listRulesWithBodies: () => [{
        entry: { id: 'always:1', name: '常驻', source: 'project', filePath: 'x', alwaysApply: true, globs: [], enabled: true, readonly: false, preview: '' },
        body: '常驻规则正文',
      }],
    } as unknown as RuleRegistry;
    const session = service.createSession({ workspaceRoot: workspace, title: '分段', permissionMode: 'ask' });
    const { text, parts } = buildEnvironmentAndInstructionParts(session, null, ruleRegistry);
    expect(parts.map((part) => part.text).join('\n')).toBe(text);
    expect(parts.map((part) => part.key)).toEqual(['environment.summary', 'rule.always:always:1']);
  });

  it('重复注入与空层：同一段正文出现两次时标出前一条；没注入的关注层如实列出', () => {
    const body = '这是一段足够长的重复正文，用来模拟同一份规范既在常驻规则又在工程规范里出现的情况。'.repeat(2);
    const snapshot = buildContextXraySnapshot({
      sessionId: 's', turnId: 't', recordedAt: '2026-11-24T03:30:00.000Z', blockedKeys: [], skipped: [],
      estimate: (text) => text.length, expectedLayers: ['memory', 'rules'],
      parts: [
        // 真实分段各带自己的小标题：去掉标题后正文相同，才算重复
        { key: 'instructions:AGENTS.md', layer: 'instructions', label: '工程规范', text: `### F:/repo/AGENTS.md\n${body}` },
        { key: 'rule.always:dup', layer: 'rules', label: '常驻规则', text: `### 常驻\n  ${body}\n` },
        { key: 'input.user', layer: 'input', label: '本轮输入', text: '你好' },
      ],
    });
    expect(snapshot.items[1]).toMatchObject({ duplicateOf: 'instructions:AGENTS.md' });
    expect(snapshot.items[0]!.duplicateOf).toBeNull();
    expect(snapshot.items[2]!.duplicateOf).toBeNull();
    // 只提示配置了却为空的层：rules 本轮有内容，memory 没有
    expect(snapshot.emptyLayers).toEqual(['memory']);
    // 没有声明配置的层就不提示（没配钩子、外部服务器的用户不会每轮看到「没有注入」）
    expect(buildContextXraySnapshot({
      sessionId: 's', turnId: 't', recordedAt: 'x', blockedKeys: [], skipped: [], estimate: (text) => text.length,
      parts: [{ key: 'input.user', layer: 'input', label: '本轮输入', text: '你好' }],
    }).emptyLayers).toEqual([]);
  });

  it('专员指引随 subagent 工具开关按需注入：开启时进提示词与透视镜，关闭后两者均剔除且静态前缀稳定', async () => {
    const SUBAGENT_GUIDANCE = 'SUBAGENT-GUIDANCE-MARKER：可用专员目录与路由纪律。';
    let subagentEnabled = true;
    const localReceived: Array<Array<{ role: string; content: unknown }>> = [];
    const localService = new SessionService({
      storage,
      memory: { buildStaticPrefix: () => STATIC_MEMORY, buildDynamicTail: () => null },
      describeTurnTools: () =>
        subagentEnabled
          ? [
              ...tools,
              { name: 'subagent', description: '派发专员', parameters: { type: 'object' }, serverName: null },
            ]
          : tools,
      providerPort: {
        name: 'test',
        async *streamTurn(req) {
          localReceived.push(req.messages.map((m) => ({ role: m.role, content: m.content })));
          yield { type: 'text-delta', delta: '好的' };
        },
      },
    });
    localService.attachSubagentHooks({
      describeSubagentContext: () => null,
      describeMainGuidance: () => SUBAGENT_GUIDANCE,
    });

    const session = localService.createSession({ workspaceRoot: workspace, title: '专员开关', permissionMode: 'ask' });

    // 1. 启用 subagent 工具时：提示词与透视镜均包含 subagent.guidance
    await localService.send({ sessionId: session.id, text: '第一轮开启专员' });
    expect(JSON.stringify(localReceived[0])).toContain(SUBAGENT_GUIDANCE);
    const snapEnabled = localService.getContextXray(session.id);
    expect(snapEnabled.items.find((item) => item.key === 'subagent.guidance')).toMatchObject({
      layer: 'subagents',
      injected: true,
      settingsSection: 'agents-subagents',
    });

    // 2. 在工具设置关闭 subagent 后：提示词与透视镜均不再包含 subagent.guidance
    subagentEnabled = false;
    await localService.send({ sessionId: session.id, text: '第二轮关闭专员' });
    expect(JSON.stringify(localReceived[1])).not.toContain(SUBAGENT_GUIDANCE);
    const snapDisabled = localService.getContextXray(session.id);
    expect(snapDisabled.items.some((item) => item.key === 'subagent.guidance')).toBe(false);

    // 3. 关闭后继续对话：系统前缀保持逐字节一致（不破坏前缀缓存）
    await localService.send({ sessionId: session.id, text: '第三轮继续关闭专员' });
    const systemPrefix2 = localReceived[1]!.filter((m) => m.role === 'system');
    const systemPrefix3 = localReceived[2]!.filter((m) => m.role === 'system');
    expect(systemPrefix3).toEqual(systemPrefix2);
  });
});
