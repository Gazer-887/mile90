import { afterEach, expect, test } from 'vitest';
import { registerMemoryEntryHandlers } from '../../src/host/ipc/memory.js';
import { IPC_CHANNELS } from '../../src/host/ipc-channels.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { MemoryService } from '../../src/core/memory/memory-service.js';
import type { MemoryEvent } from '../../src/shared/contracts.js';
import { createIsolatedTestContext, MutableClock } from './test-helpers.js';

const cleanup: Array<() => void> = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()?.();
});

function fixture() {
  const ctx = createIsolatedTestContext('jsll-turn-activity-');
  cleanup.push(() => ctx.cleanup());
  const clock = new MutableClock();
  const storage = new SqliteStorage({
    dataDir: ctx.dataDir, workspaceRoots: [ctx.workspaceDir], requireTestMarker: true, clock,
  });
  cleanup.push(() => storage.close());
  const events: MemoryEvent[] = [];
  const reflectPlan = { title: '回滚策略', summary: '更新失败后从只读快照恢复原文件。' };
  const memory = new MemoryService({
    storage, clock, onEvent: event => events.push(event),
    resolveModel: () => ({ providerId: 'test', modelId: 'offline' }),
    isNetworkPreAuthorized: () => true,
    completeOnceDetailed: async () => ({
      text: JSON.stringify([{
        evidenceStatus: 'verified', layer: 'playbook', scope: 'global', title: reflectPlan.title, summary: reflectPlan.summary,
        triggerCondition: '文件更新中断', tags: ['rollback'],
      }]),
      usage: null, truncated: false, finishReason: 'stop',
    }),
  });
  cleanup.push(() => memory.dispose());
  const project = storage.createProject({ name: '记忆活动', rootPath: ctx.workspaceDir });
  const session = storage.createSession({ workspaceRoot: ctx.workspaceDir, title: '记忆活动', projectId: project.id });
  const sessionId = session.id;
  const turn = storage.createTurn({ id: 'turn-1', sessionId, providerId: null, modelId: null });
  for (const [id, toolName, input, status] of [
    ['failed', 'run_command', { command: 'npm test rollback.ts' }, 'failed'],
    ['repaired', 'edit_file', { path: 'rollback.ts' }, 'completed'],
    ['verified', 'run_command', { command: 'npm test rollback.ts' }, 'completed'],
  ] as const) {
    storage.upsertMessage({ id, sessionId, turnId: turn.id, role: 'tool', toolName, status,
      content: JSON.stringify({ input, output: { exitCode: status === 'failed' ? 1 : 0 } }) });
  }
  const query = () => memory.getTurnMemoryActivity({ sessionId });
  return { clock, reflectPlan, storage, memory, events, session, sessionId, turn, query };
}

test('静态画像与事实确实注入前缀，回复只记录动态召回，兼容旧调用', () => {
  const { memory, storage, session, turn, query } = fixture();
  expect(storage.getStorageMeta().schemaVersion).toBe(22);
  memory.updateConfig({ autoReflectEnabled: false, autoExtractProfileEnabled: false });
  memory.saveProfile({ category: 'identity', scope: 'global', label: '称呼', key: '称呼', value: '小林' });
  memory.saveEntry({ layer: 'fact', scope: 'global', title: 'SQLite 版本', summary: '本机 SQLite 使用 WAL' });
  const dynamic = memory.saveEntry({
    layer: 'playbook', scope: 'global', title: 'SQLite 锁表处理', summary: 'SQLite 迁移先检查长事务',
    triggerCondition: 'SQLite 迁移锁表', tags: ['sqlite', 'migration'],
  });
  const prefix = memory.buildStaticPrefix(session);
  expect(prefix).toContain('小林');
  expect(prefix).toContain('SQLite 版本');
  const input = { session, userText: 'sqlite migration 迁移锁表怎么处理', isFirstTurn: false };
  expect(memory.buildDynamicTail({ ...input, turnId: 'direct' })).toContain(dynamic.title);
  expect(query()[0].recalled.map(item => item.id)).toEqual([dynamic.id]);
  expect(query()[0].unread).toBe(false);
  memory.buildDynamicTail(input);
  expect(query()).toHaveLength(1);
  memory.handleTurnCompleted({ ...input, turn, hadToolCalls: false, hadErrorRecovery: false });
  expect(query().find(row => row.turnId === turn.id)?.recalled.map(item => item.id)).toEqual([dynamic.id]);
});

test('主动保存不亮点，真实自动复盘点亮，已读广播且修改撤回实时水合', async () => {
  const { memory, storage, session, sessionId, turn, query, events } = fixture();
  memory.updateConfig({ autoReflectEnabled: true });
  const keys = { sessionId, turnId: turn.id };
  const entry = memory.saveEntry({
    layer: 'fact', scope: 'global', title: '字体', summary: '书籍使用宋体', sourceSessionId: 'fake',
  }, keys);
  expect(query()[0]).toMatchObject({ unread: false, saved: [{ id: entry.id, origin: 'active' }] });
  expect(memory.getTurnMemoryActivity({ sessionId: 'fake' })).toEqual([]);
  expect(JSON.stringify(storage.getAppState('memory.turnActivity.v1'))).not.toContain('宋体');
  events.length = 0;
  memory.handleTurnCompleted({ session, turn, userText: '文件更新已恢复', hadToolCalls: true, hadErrorRecovery: true });
  await memory.flushBackgroundTasks();
  expect(query()[0]).toMatchObject({
    unread: true, saved: [{ id: entry.id, origin: 'active' }, { title: '回滚策略', origin: 'auto-reflect' }],
  });
  const changed = { type: 'turnActivity.changed', ...keys };
  expect(storage.getMemoryEntry(query()[0].saved[1]!.id)).toMatchObject({ scope: 'project', projectId: session.projectId });
  expect(events).toContainEqual(changed);
  events.length = 0;
  expect(memory.markTurnMemoryActivityRead({ ...keys, sessionId: 'other' }).updated).toBe(false);
  expect(memory.markTurnMemoryActivityRead(keys).updated).toBe(true);
  expect(memory.markTurnMemoryActivityRead(keys).updated).toBe(false);
  expect(events).toEqual([changed]);
  expect(query()[0].unread).toBe(false);
  memory.updateEntry({ id: entry.id, title: '新版字体', summary: '改用黑体' });
  expect(query()[0].saved[0]).toMatchObject({ title: '新版字体', summary: '改用黑体' });
  memory.revokeMemory({ id: entry.id });
  expect(query()[0].saved[0].status).toBe('revoked');
});

test('IPC 使用严格入参，查询和标记已读均按会话与轮次隔离', async () => {
  const { memory, session, sessionId, turn } = fixture();
  memory.updateConfig({ autoReflectEnabled: true });
  memory.handleTurnCompleted({ session, turn, userText: '更新已恢复', hadToolCalls: true, hadErrorRecovery: true });
  await memory.flushBackgroundTasks();
  const handlers = new Map<string, (sender: unknown, input: unknown) => unknown>();
  registerMemoryEntryHandlers(
    (channel, handler) => { handlers.set(channel, handler); },
    (schema, raw) => schema.parse(raw),
    () => ({
      listEntries: input => memory.listEntries(input),
      saveEntry: input => memory.saveEntry(input),
      updateEntry: input => memory.updateEntry(input),
      revokeEntry: input => memory.revokeMemory(input),
      restoreEntry: input => memory.restoreMemory(input),
      listJournal: input => memory.listJournal(input),
      getTurnMemoryActivity: input => memory.getTurnMemoryActivity(input),
      markTurnMemoryActivityRead: input => memory.markTurnMemoryActivityRead(input),
    }),
  );
  const get = handlers.get(IPC_CHANNELS.MEMORY_GET_TURN_ACTIVITY)!;
  const mark = handlers.get(IPC_CHANNELS.MEMORY_MARK_TURN_ACTIVITY_READ)!;
  const keys = { sessionId, turnId: turn.id };
  expect(() => get(null, keys)).toThrow();
  expect(() => mark(null, { ...keys, extra: true })).toThrow();
  expect(() => mark(null, { ...keys, turnId: '' })).toThrow();
  expect(get(null, { sessionId })).toMatchObject([{ ...keys, unread: true }]);
  expect(mark(null, keys)).toEqual({ updated: true });
  expect(get(null, { sessionId })).toMatchObject([{ ...keys, unread: false }]);
});

test('同一时间戳下保留最近写入的 200 轮，重复召回不挤占容量，物理缺失条目跳过', () => {
  const { memory, session, storage, query } = fixture();
  memory.saveEntry({ layer: 'playbook', scope: 'global', title: 'SQLite 迁移', summary: 'SQLite migration 备份' });
  const recall = (turnId: string) => memory.buildDynamicTail({
    session, turnId, userText: 'sqlite migration 迁移', isFirstTurn: false,
  });
  for (let i = 0; i < 200; i++) recall(String(i));
  expect(query()).toHaveLength(200);
  recall('0');
  recall('200');
  const rows = query();
  expect(rows).toHaveLength(200);
  expect(rows[0].turnId).toBe('200');
  expect(rows.find(row => row.turnId === '0')?.recalled).toHaveLength(1);
  expect(rows.some(row => row.turnId === '1')).toBe(false);
  const key = 'memory.turnActivity.v1';
  const stored = storage.getAppState(key) as Array<{ recalledIds: string[] }>;
  stored[0].recalledIds.push('missing');
  storage.setAppState(key, stored);
  expect(query()[0].recalled).toHaveLength(1);
});

test('旧调用省略 turnId 的失败轮脏 pending 不串入后续未召回轮，正常兜底仍归属本轮', () => {
  const { memory, storage, clock, session, sessionId, query } = fixture();
  memory.updateConfig({ autoReflectEnabled: false, autoExtractProfileEnabled: false });
  const entry = memory.saveEntry({
    layer: 'playbook', scope: 'global', title: 'SQLite 锁表处理', summary: 'SQLite 迁移先检查长事务',
    triggerCondition: 'SQLite 迁移锁表', tags: ['sqlite', 'migration'],
  });
  memory.buildDynamicTail({ session, userText: 'sqlite migration 迁移锁表怎么处理', isFirstTurn: false });
  clock.advanceMs(60_000);
  const nextTurn = storage.createTurn({ id: 'turn-2', sessionId, providerId: null, modelId: null });
  expect(nextTurn.startedAt).toBe(clock.nowIso());
  memory.handleTurnCompleted({ session, turn: nextTurn, userText: '屏蔽动态尾块后完成', hadToolCalls: false, hadErrorRecovery: false });
  expect(query().find(row => row.turnId === nextTurn.id)).toBeUndefined();
  expect(query()).toEqual([]);

  clock.advanceMs(60_000);
  const thirdTurn = storage.createTurn({ id: 'turn-3', sessionId, providerId: null, modelId: null });
  memory.buildDynamicTail({ session, userText: 'sqlite migration 迁移锁表怎么处理', isFirstTurn: false });
  memory.handleTurnCompleted({ session, turn: thirdTurn, userText: 'sqlite migration', hadToolCalls: false, hadErrorRecovery: false });
  expect(query().find(row => row.turnId === thirdTurn.id)?.recalled.map(item => item.id)).toEqual([entry.id]);
  expect(query().some(row => row.turnId === nextTurn.id)).toBe(false);
});

test('已读快照游标不清除打开弹层后新落库的自动复盘未读，看完新项后正常清零并广播', async () => {
  const { memory, session, sessionId, turn, query, events, clock, reflectPlan } = fixture();
  memory.updateConfig({ autoReflectEnabled: true, autoExtractProfileEnabled: false });
  const keys = { sessionId, turnId: turn.id };
  memory.handleTurnCompleted({ session, turn, userText: '文件更新已恢复', hadToolCalls: true, hadErrorRecovery: true });
  await memory.flushBackgroundTasks();
  const seenSavedIds = query()[0]?.saved.map(item => item.id) ?? [];
  expect(seenSavedIds).toHaveLength(1);
  expect(query()[0].unread).toBe(true);

  clock.advanceMs(5_000);
  reflectPlan.title = '灰度发布经验';
  reflectPlan.summary = '灰度发布需先观察错误率再全量放量。';
  memory.handleTurnCompleted({ session, turn, userText: '又一次复盘落库', hadToolCalls: true, hadErrorRecovery: true });
  await memory.flushBackgroundTasks();
  expect(query()[0].saved.map(item => item.title)).toContain('灰度发布经验');
  expect(query()[0].saved).toHaveLength(2);

  events.length = 0;
  expect(memory.markTurnMemoryActivityRead({ ...keys, seenSavedIds })).toEqual({ updated: false });
  expect(query()[0].unread).toBe(true);
  expect(events).toEqual([]);

  expect(memory.markTurnMemoryActivityRead({ ...keys, seenSavedIds: query()[0].saved.map(item => item.id) }))
    .toEqual({ updated: true });
  expect(query()[0].unread).toBe(false);
  expect(events).toEqual([{ type: 'turnActivity.changed', ...keys }]);
});

test('同一记忆先记为自动复盘后被主动保存时归属收敛为 active 且不留误点未读', async () => {
  const { memory, session, sessionId, turn, query } = fixture();
  memory.updateConfig({ autoReflectEnabled: true, autoExtractProfileEnabled: false });
  memory.handleTurnCompleted({ session, turn, userText: '文件更新已恢复', hadToolCalls: true, hadErrorRecovery: true });
  await memory.flushBackgroundTasks();
  const id = query()[0].saved[0].id;
  expect(query()[0]).toMatchObject({ unread: true, saved: [{ id, origin: 'auto-reflect' }] });

  memory.saveEntry({
    id, layer: 'playbook', scope: 'global', title: '回滚策略（已人工核对）', summary: '更新失败后从只读快照恢复原文件。',
  }, { sessionId, turnId: turn.id });
  expect(query()[0].saved.filter(item => item.id === id)).toEqual([
    expect.objectContaining({ id, origin: 'active', title: '回滚策略（已人工核对）' }),
  ]);
  expect(query()[0].unread).toBe(false);
});

test('标记已读 IPC 严格校验 seenSavedIds 且非法入参不改磁盘状态', async () => {
  const { memory, session, sessionId, turn, query } = fixture();
  memory.updateConfig({ autoReflectEnabled: true, autoExtractProfileEnabled: false });
  memory.handleTurnCompleted({ session, turn, userText: '更新已恢复', hadToolCalls: true, hadErrorRecovery: true });
  await memory.flushBackgroundTasks();
  const handlers = new Map<string, (sender: unknown, input: unknown) => unknown>();
  registerMemoryEntryHandlers(
    (channel, handler) => { handlers.set(channel, handler); },
    (schema, raw) => schema.parse(raw),
    () => ({
      listEntries: input => memory.listEntries(input),
      saveEntry: input => memory.saveEntry(input),
      updateEntry: input => memory.updateEntry(input),
      revokeEntry: input => memory.revokeMemory(input),
      restoreEntry: input => memory.restoreMemory(input),
      listJournal: input => memory.listJournal(input),
      getTurnMemoryActivity: input => memory.getTurnMemoryActivity(input),
      markTurnMemoryActivityRead: input => memory.markTurnMemoryActivityRead(input),
    }),
  );
  const mark = handlers.get(IPC_CHANNELS.MEMORY_MARK_TURN_ACTIVITY_READ)!;
  const keys = { sessionId, turnId: turn.id };
  expect(() => mark(null, { ...keys, seenSavedIds: 'not-array' })).toThrow();
  expect(() => mark(null, { ...keys, seenSavedIds: [123] })).toThrow();
  expect(() => mark(null, { ...keys, seenSavedIds: [''], extra: 1 })).toThrow();
  expect(query()[0].unread).toBe(true);
  expect(mark(null, { ...keys, seenSavedIds: query()[0].saved.map(item => item.id) })).toEqual({ updated: true });
  expect(query()[0].unread).toBe(false);
});
