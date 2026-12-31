import React from 'react';
import { expect, test, vi } from 'vitest';
import { FakeBrowserEnv, extractNodeText, findElements, makeMessage, makeTurn, mountReactTree } from './plan18-stage2-ui-harness';
import { useMemoryGovernance } from '../../src/renderer/src/components/chat/MemoryGovernanceSections';
import { TimelineList } from '../../src/renderer/src/components/chat/TimelineList';
import { MemorySettingsPane } from '../../src/renderer/src/components/settings/MemorySettingsPane';
import type { MemoryEntry, Project, TurnMemoryActivityRecord } from '../../src/shared/contracts';

const entry: MemoryEntry = {
  id: 'a', scope: 'global', layer: 'fact', title: '迁移规范', summary: '升级先备份', body: '',
  status: 'active', tags: [], touchedFiles: [], mergedFromIds: [], createdAt: '2026-01-01', updatedAt: '2026-01-01',
  projectId: null, triggerCondition: null, emotion: null, intensity: null, quoteAnchor: null, occurredOn: null,
  sourceSessionId: null, sourceTurnId: null, sourceSnippet: null, sourceMissing: false, extractorVersion: 'test',
  supersededById: null, hitCount: 4, lastInjectedAt: null, decayScore: 0, revokedAt: null, revokedReason: null,
};
const links = [{ artifactId: 'one', memoryId: 'a', name: '原规则', status: 'unmodified', enabled: true },
  { artifactId: 'two', memoryId: 'b', name: '自定义', status: 'userModified', enabled: true }];

function Reply({ withActivity }: { withActivity: boolean }) {
  const governance = useMemoryGovernance('p', 't');
  const activity: TurnMemoryActivityRecord | undefined = withActivity ? {
    sessionId: 's', turnId: 't', unread: false, updatedAt: '2026-01-01', saved: [], recalled: [{
      id: 'm1', title: '本轮经验', summary: '摘要', origin: undefined, layer: 'fact', scope: 'global',
      status: 'active', updatedAt: '2026-01-01',
    }],
  } : undefined;
  return <TimelineList sessionId="s" turns={[makeTurn('t', 's', 'stopped')]}
    messages={[makeMessage({ id: 'u', turnId: 't', sessionId: 's', role: 'user', content: '问', seq: 1 }),
      makeMessage({ id: 'a', turnId: 't', sessionId: 's', role: 'assistant', content: '最新回复', seq: 2, status: 'stopped' })]}
    fileChanges={[]} approvalAudits={[]} onOpenFileDiff={() => undefined}
    turnMemoryActivity={activity ? new Map([['t', activity]]) : undefined}
    onMarkTurnMemoryRead={() => undefined} {...governance} />;
}

function mount(element: React.ReactElement, env: FakeBrowserEnv) {
  const view = mountReactTree(element);
  const find = (name: string) => findElements(view.tree, el => el.props[name] !== undefined);
  const click = async (label: string) => {
    const target = label === 'trigger' ? find('data-memory-trigger')[0] :
      findElements(view.tree, el => typeof el.props.onClick === 'function' && extractNodeText(el).includes(label))
        .sort((a, b) => extractNodeText(a).length - extractNodeText(b).length)[0];
    expect(target, label + ' / ' + extractNodeText(view.tree).slice(0, 500)).toBeDefined();
    (target!.props.onClick as () => void)();
    await view.settle(env);
  };
  return { click, view, find, close() { view.unmount(); env.restore(); } };
}

test.each([true, false])('记忆保护状态异常为 %s 时设置页按宿主状态显示恢复提示', async damaged => {
  const list = async () => ({ items: [], total: 0, page: 1, pageSize: 20 });
  const status = vi.fn(async () => ({ memoryProtectionUnavailable: damaged }));
  const env = new FakeBrowserEnv({
    memoryGetStatus: status, memoryListProfiles: list, memoryListEntries: list,
    memorySubscribe: () => () => undefined,
  });
  const { view, close } = mount(<MemorySettingsPane />, env);
  try {
    await view.settle(env);
    expect(status).toHaveBeenCalled();
    const warnings = findElements(view.tree, el => el.props.role === 'alert' && extractNodeText(el).includes('保护记录'));
    expect(warnings).toHaveLength(damaged ? 1 : 0);
    if (damaged) expect(extractNodeText(warnings[0]!)).toContain('备份');
  } finally { close(); }
});

test('重挂后没有新建议也可恢复各批次撤销入口，失败后能重试', async () => {
  const undo = vi.fn().mockRejectedValueOnce(new Error('retry')).mockResolvedValue({});
  const env = new FakeBrowserEnv({
    memoryListPromotionCandidates: async () => [],
    memoryPreviewMaintenance: async () => ({ clusters: [], undoable: [
      { id: 'last', createdAt: '2026-12-27T10:00:00Z' }, { id: 'older', createdAt: '2026-12-26T10:00:00Z' },
    ].slice(undo.mock.calls.length > 1 ? 1 : 0) }),
    memoryUndoMaintenanceBatch: undo, memorySubscribe: () => () => undefined,
  });
  const { view, click, close, find } = mount(<Reply withActivity={false} />, env);
  try {
    await view.settle(env);
    expect(find('data-memory-unread-dot')).toHaveLength(0);
    await click('trigger');
    const buttons = () => findElements(view.tree, el => typeof el.props.onClick === 'function' &&
      extractNodeText(el) === '撤销本次整理');
    expect(buttons()).toHaveLength(2);
    await click('撤销本次整理');
    expect(buttons()).toHaveLength(2);
    await click('撤销本次整理');
    expect(undo.mock.calls).toEqual(Array(2).fill([{ receiptId: 'last', projectId: 'p' }]));
    expect(buttons()).toHaveLength(1);
  } finally { close(); }
});

test('新操作开始时清掉上一次已撤销提示，失败后只显示失败提示且不留旧成功条', async () => {
  const apply = vi.fn().mockResolvedValueOnce({ receipt: { id: 'r1' } }).mockRejectedValueOnce(new Error('capacity'));
  const undo = vi.fn(async () => ({}));
  const dup = { id: 'dup-a', kind: 'duplicate' as const, scope: 'global' as const, entries: [entry] };
  const env = new FakeBrowserEnv({
    memoryListPromotionCandidates: async () => [],
    memoryPreviewMaintenance: async () => {
      if (apply.mock.calls.length === 0) return { clusters: [dup], undoable: [] };
      if (undo.mock.calls.length === 0) return { clusters: [], undoable: [{ id: 'r1', createdAt: entry.createdAt }] };
      return { clusters: [{ ...dup, id: 'dup-b' }], undoable: [] };
    },
    memoryApplyMaintenanceBatch: apply, memoryUndoMaintenanceBatch: undo, memorySubscribe: () => () => undefined,
  });
  const { view, click, close } = mount(<Reply withActivity={false} />, env);
  try {
    await view.settle(env);
    await click('trigger');
    await click('待整理摘要');
    await click('整批整理');
    expect(apply).toHaveBeenCalledTimes(1);
    await click('撤销本次整理');
    expect(undo).toHaveBeenCalledTimes(1);
    expect(extractNodeText(view.tree)).toContain('已撤销整理');
    await click('待整理摘要');
    await click('整批整理');
    expect(apply).toHaveBeenCalledTimes(2);
    expect(extractNodeText(view.tree)).not.toContain('已撤销整理');
    const alerts = findElements(view.tree, el => el.props.role === 'alert');
    expect(alerts).toHaveLength(1);
    expect(extractNodeText(alerts[0]!)).toContain('操作未完成');
  } finally { close(); }
});

test.each([false, true])('最新回复弹层阅读清未读、展开草稿只读、整批整理可撤销且不冒红点（普通记忆=%s）', async withActivity => {
  const promote = vi.fn();
  const apply = vi.fn(async () => ({ receipt: { id: 'receipt' } }));
  const undo = vi.fn(async () => ({}));
  const env = new FakeBrowserEnv({
    memoryListPromotionCandidates: async () => [{ memoryId: 'a', title: entry.title, hitCount: 4, mergedCount: 3,
      drafts: [{ kind: 'skill', body: '技能正文' }] }],
    memoryPreviewMaintenance: async () => ({
      undoable: apply.mock.calls.length > undo.mock.calls.length ? [{ id: 'receipt', createdAt: entry.createdAt }] : [],
      clusters: apply.mock.calls.length > undo.mock.calls.length ? [] :
      ['duplicate', 'conflict'].map(kind => ({ id: kind, kind, scope: 'global', entries: [entry] })) }),
    memoryApplyMaintenanceBatch: apply, memoryUndoMaintenanceBatch: undo, memoryPromote: promote,
    memorySubscribe: () => () => undefined,
  });
  const { view, click, close, find } = mount(<Reply withActivity={withActivity} />, env);
  try {
    await view.settle(env);
    expect(find('data-memory-trigger')).toHaveLength(1);
    expect(find('data-memory-unread-dot')).toHaveLength(1);
    await click('trigger');
    expect(extractNodeText(view.tree)).toContain('建议升格');
    expect(find('data-memory-unread-dot')).toHaveLength(0);
    await click(entry.title);
    expect(extractNodeText(view.tree)).toContain('召回 4 次');
    expect(extractNodeText(view.tree)).toContain('技能正文');
    expect(promote).not.toHaveBeenCalled();
    await click('待整理摘要');
    expect(extractNodeText(view.tree)).toContain('疑似冲突，保留原文');
    expect(apply).not.toHaveBeenCalled();
    await click('整批整理');
    expect(apply).toHaveBeenCalledWith({ projectId: 'p', clusterIds: ['duplicate'] });
    expect(find('data-memory-unread-dot')).toHaveLength(0);
    await click('撤销本次整理');
    expect(undo).toHaveBeenCalledWith({ receiptId: 'receipt', projectId: 'p' });
    await click('trigger');
    expect(find('data-memory-trigger')).toHaveLength(1);
    expect(find('data-memory-unread-dot')).toHaveLength(0);
  } finally { close(); }
});

test('设置页切项目、停用并恢复继承，撤回前分级勾选', async () => {
  const revoke = vi.fn(async () => ({ revokedIds: ['a'], cascadedIds: ['b'] }));
  let rows: Record<string, unknown>[] = [];
  const set = vi.fn(async input => {
    rows = [{ ...input, revision: 'new' }];
    return rows[0];
  });
  const clear = vi.fn(async () => { rows = []; });
  const env = new FakeBrowserEnv({
    memoryListProjectOverrides: async () => rows, memorySetProjectOverride: set, memoryClearProjectOverride: clear,
    memoryPreviewRevokeMemory: async () => ({ revokedIds: ['a'], cascadedIds: ['b'], linkedArtifacts: links }),
    memoryRevokeEntry: revoke,
  });
  const { view, click, close } = mount(<MemorySettingsPane activeProjectId="p" initialSubTab="facts"
    projects={[{ id: 'p', name: '项目甲', rootPath: '/project' } as Project]}
    initialEntries={{ items: [entry], total: 1, page: 1, pageSize: 20 }} />, env);
  try {
    await view.settle(env);
    await click('全部范围');
    await click('项目甲');
    await click('本项目停用');
    expect(set).toHaveBeenCalledWith(expect.objectContaining({ projectId: 'p', entryId: 'a', mode: 'disabled' }));
    await click('撤回例外');
    expect(clear).toHaveBeenCalledWith({ projectId: 'p', entryId: 'a', expectedVersion: 'new' });
    await click('例外摘要');
    const field = findElements(view.tree, el => el.props['aria-label'] === '例外摘要')[0]!;
    (field.props.onChange as (e: unknown) => void)({ target: { value: '本地备份' } });
    await view.settle(env);
    await click('应用例外');
    expect(set).toHaveBeenLastCalledWith({ projectId: 'p', entryId: 'a', expectedVersion: null, mode: 'override', summary: '本地备份' });
    expect(extractNodeText(view.tree)).toContain('局部例外 · 例外摘要');
    expect(extractNodeText(view.tree)).not.toContain('局部例外 · 本地备份');
    expect(extractNodeText(view.tree)).toContain('本地备份');
    await click('撤回例外');
    await click('撤回');
    expect(revoke).not.toHaveBeenCalled();
    expect(extractNodeText(view.tree)).toContain('另将撤回 1 条');
    const boxes = findElements(view.tree, el => el.type === 'label' && extractNodeText(el).includes('同时停用'))
      .map(l => findElements(l, el => el.type === 'input')[0]);
    expect(boxes.map(b => b.props.checked)).toEqual([true, false]);
    await click('确认撤回');
    expect(revoke).toHaveBeenCalledWith({ id: 'a', actor: 'user', disableArtifactIds: ['one'] });
  } finally { close(); }
});

test.each([false, true])('回收站按勾选恢复关联规则 %s', async checked => {
  const restore = vi.fn(async () => ({ restoredIds: ['a'], blockedByUpstreamIds: [] }));
  const env = new FakeBrowserEnv({ memoryRestoreEntry: restore,
    memoryListRestoreLinkedArtifacts: async () => [{ ...links[0], enabled: false }] });
  const { view, click, close } = mount(<MemorySettingsPane initialSubTab="revoked"
    initialEntries={{ items: [{ ...entry, status: 'revoked' }], total: 1, page: 1, pageSize: 20 }} />, env);
  try {
    await view.settle(env);
    const label = findElements(view.tree, el => el.type === 'label' && extractNodeText(el).includes('同时启用'))[0]!;
    const box = findElements(label, el => el.type === 'input')[0]!;
    expect(box.props.checked).toBe(false);
    if (checked) {
      (box.props.onChange as (e: unknown) => void)({ target: { checked: true } });
      await view.settle(env);
    }
    await click('恢复');
    expect(restore).toHaveBeenCalledWith({ id: 'a', actor: 'user', enableArtifactIds: checked ? ['one'] : [] });
  } finally { close(); }
});

test('项目例外重拉失败时禁止猜测写入，只读重试后用真实版本恢复继承', async () => {
  let rows: Array<Record<string, unknown>> = [{ projectId: 'p', entryId: 'a', mode: 'disabled', revision: 'r1', updatedAt: '2026-01-01' }];
  let failList = false;
  let releaseRead!: () => void;
  const slowRead = new Promise<void>(resolve => { releaseRead = resolve; });
  let listCalls = 0;
  const set = vi.fn(async (input: Record<string, unknown>) => {
    if (rows.length || input.expectedVersion !== null) throw new Error('stale');
    rows = [{ ...input, revision: 'r3' }];
    return rows[0];
  });
  const clear = vi.fn(async (input: Record<string, unknown>) => {
    if (failList || input.expectedVersion !== rows[0]?.revision) throw new Error('cannot clear');
    rows = [];
  });
  const env = new FakeBrowserEnv({
    memoryGetStatus: async () => ({ memoryProtectionUnavailable: failList }),
    memoryListProjectOverrides: async () => {
      listCalls += 1;
      if (listCalls === 1) await slowRead;
      if (failList) throw new Error('overrides unavailable');
      return rows;
    },
    memorySetProjectOverride: set, memoryClearProjectOverride: clear,
  });
  const { view, click, close } = mount(<MemorySettingsPane activeProjectId="p" initialSubTab="facts"
    projects={[{ id: 'p', name: '项目甲', rootPath: '/project' } as Project]}
    initialEntries={{ items: [entry], total: 1, page: 1, pageSize: 20 }} />, env);
  const text = () => extractNodeText(view.tree);
  const alerts = () => findElements(view.tree, el => el.props.role === 'alert');
  try {
    await view.settle(env);
    await click('全部范围');
    await click('项目甲');
    await view.settle(env);
    expect(listCalls).toBe(1);
    expect(text()).not.toContain('本项目停用');
    expect(text()).not.toContain('撤回例外');
    expect(alerts()).toHaveLength(0);
    releaseRead();
    await view.settle(env);
    expect(text()).toContain('局部例外');
    const callsBeforeFail = listCalls;
    failList = true;
    await click('撤回例外');
    await view.settle(env);
    expect(listCalls).toBeGreaterThan(callsBeforeFail);
    expect(text()).not.toContain('局部例外');
    expect(text()).not.toContain('本项目停用');
    expect(alerts()).toHaveLength(1);
    expect(text()).toContain('重新读取');
    await click('重新读取');
    expect(alerts()).toHaveLength(1);
    expect(clear).toHaveBeenCalledTimes(1);
    failList = false;
    rows[0]!.revision = 'r2';
    await click('重新读取');
    await view.settle(env);
    expect(set).not.toHaveBeenCalled();
    expect(clear).toHaveBeenCalledTimes(1);
    expect(text()).toContain('局部例外');
    expect(alerts()).toHaveLength(0);
    await click('撤回例外');
    expect(clear).toHaveBeenLastCalledWith({ projectId: 'p', entryId: 'a', expectedVersion: 'r2' });
    expect(rows).toHaveLength(0);
    await click('本项目停用');
    expect(rows[0]?.revision).toBe('r3');
    expect(text()).toContain('局部例外');
  } finally { close(); }
});

test('保护异常横幅在宿主事件刷新且后端状态恢复后自动消失，未恢复时持续保留', async () => {
  let unavailable = true;
  let notify: ((event: { type: string }) => void) | null = null;
  const env = new FakeBrowserEnv({
    memoryGetStatus: async () => ({ memoryProtectionUnavailable: unavailable }),
    memoryListProfiles: async () => ({ items: [], total: 0, page: 1, pageSize: 20 }),
    memoryListEntries: async () => ({ items: [], total: 0, page: 1, pageSize: 20 }),
    memorySubscribe: (fn: (event: { type: string }) => void) => {
      notify = fn;
      return () => { notify = null; };
    },
  });
  const { view, close } = mount(<MemorySettingsPane />, env);
  try {
    await view.settle(env);
    const banner = () => findElements(view.tree, el => el.props.role === 'alert' && extractNodeText(el).includes('保护记录'));
    expect(banner()).toHaveLength(1);
    expect(notify).not.toBeNull();

    unavailable = false;
    notify!({ type: 'entry.changed' });
    await view.settle(env);
    expect(banner()).toHaveLength(0);

    unavailable = true;
    notify!({ type: 'entry.changed' });
    await view.settle(env);
    expect(banner()).toHaveLength(1);
  } finally { close(); }
});


test('局部例外写入失败但重读成功时原版本未变仍提示失败，下一次真实写作用最新版本直接生效', async () => {
  let rows: Array<Record<string, unknown>> = [{ projectId: 'p', entryId: 'a', mode: 'disabled', revision: 'r1', updatedAt: '2026-01-01T00:00:00.000Z' }];
  let failClearOnce = false;
  let listCalls = 0;
  const clear = vi.fn(async (input: { expectedVersion?: string }) => {
    if (failClearOnce) { failClearOnce = false; throw new Error('transient clear fault'); }
    if (input.expectedVersion !== rows[0]?.revision) throw new Error('stale clear');
    rows = [];
  });
  const set = vi.fn(async (input: Record<string, unknown>) => {
    const cur = rows[0];
    if (cur ? input.expectedVersion !== (cur.revision ?? cur.updatedAt) : input.expectedVersion !== null) throw new Error('stale set');
    rows = [{ ...input, revision: 'rev-' + (listCalls + 10) }];
    return rows[0];
  });
  const env = new FakeBrowserEnv({
    memoryGetStatus: async () => ({ memoryProtectionUnavailable: false }),
    memoryListProjectOverrides: async () => { listCalls += 1; return rows; },
    memorySetProjectOverride: set, memoryClearProjectOverride: clear,
  });
  const { view, click, close } = mount(<MemorySettingsPane activeProjectId="p" initialSubTab="facts"
    projects={[{ id: 'p', name: '项目甲', rootPath: '/project' } as Project]}
    initialEntries={{ items: [entry], total: 1, page: 1, pageSize: 20 }} />, env);
  try {
    await view.settle(env);
    await click('全部范围');
    await click('项目甲');
    await view.settle(env);
    expect(extractNodeText(view.tree)).toContain('局部例外');
    expect(findElements(view.tree, el => el.props.role === 'alert')).toHaveLength(0);
    const callsBefore = listCalls;

    // 写失败、重读成功（failList 始终 false，宿主保护状态也始终正常）
    failClearOnce = true;
    await click('撤回例外');
    await view.settle(env);
    await view.settle(env);
    expect(listCalls).toBeGreaterThan(callsBefore);
    expect(clear).toHaveBeenCalledTimes(1);
    expect(rows).toHaveLength(1); // 拒绝写入与磁盘未变配对
    expect(extractNodeText(view.tree)).toContain('局部例外');
    // 读回同一版本表明撤回没有生效，重试成功后才清除提示。
    expect(extractNodeText(view.tree)).toContain('未能撤回');
    expect(findElements(view.tree, el => el.props.role === 'alert')).toHaveLength(1);

    // 恢复后第一次有效操作直接按当前版本成功
    await click('撤回例外');
    await view.settle(env);
    expect(clear).toHaveBeenCalledTimes(2);
    expect(clear).toHaveBeenLastCalledWith({ projectId: 'p', entryId: 'a', expectedVersion: 'r1' });
    expect(rows).toHaveLength(0);
    expect(findElements(view.tree, el => el.props.role === 'alert')).toHaveLength(0);
  } finally { close(); }
});

test('写失败且重读失败后只读重新读取恢复时无需试写，清除全部告警并按新拉版本一次撤回', async () => {
  let rows: Array<Record<string, unknown>> = [{ projectId: 'p', entryId: 'a', mode: 'disabled', revision: 'r1', updatedAt: '2026-01-01T00:00:00.000Z' }];
  let failAll = false;
  const clear = vi.fn(async (input: { expectedVersion?: string }) => {
    if (failAll || input.expectedVersion !== rows[0]?.revision) throw new Error('cannot clear');
    rows = [];
  });
  const env = new FakeBrowserEnv({
    memoryGetStatus: async () => ({ memoryProtectionUnavailable: failAll }),
    memoryListProjectOverrides: async () => { if (failAll) throw new Error('read fault'); return rows; },
    memoryClearProjectOverride: clear,
  });
  const { view, click, close } = mount(<MemorySettingsPane activeProjectId="p" initialSubTab="facts"
    projects={[{ id: 'p', name: '项目甲', rootPath: '/project' } as Project]}
    initialEntries={{ items: [entry], total: 1, page: 1, pageSize: 20 }} />, env);
  try {
    await view.settle(env);
    await click('全部范围');
    await click('项目甲');
    await view.settle(env);
    failAll = true;
    await click('撤回例外');
    await view.settle(env);
    expect(extractNodeText(view.tree)).toContain('重新读取');
    expect(extractNodeText(view.tree)).not.toContain('局部例外');
    // 故障期间外部把版本推进为 r9
    rows = [{ projectId: 'p', entryId: 'a', mode: 'override', summary: '外部新版本', revision: 'r9', updatedAt: '2026-01-02T00:00:00.000Z' }];
    failAll = false;
    const callsBeforeReload = clear.mock.calls.length;
    await click('重新读取');
    await view.settle(env);
    await view.settle(env);
    expect(clear.mock.calls.length).toBe(callsBeforeReload); // 重读未偷偷发写
    expect(extractNodeText(view.tree)).toContain('局部例外');
    expect(findElements(view.tree, el => el.props.role === 'alert')).toHaveLength(0);
    await click('撤回例外');
    await view.settle(env);
    expect(clear).toHaveBeenLastCalledWith({ projectId: 'p', entryId: 'a', expectedVersion: 'r9' });
    expect(rows).toHaveLength(0);
  } finally { close(); }
});

test('慢读取中切换项目与迟到旧回执不串项目、不覆盖新代次', async () => {
  const resolvers = new Map<string, Array<(rows: Array<Record<string, unknown>>) => void>>();
  const env = new FakeBrowserEnv({
    memoryGetStatus: async () => ({ memoryProtectionUnavailable: false }),
    memoryListProjectOverrides: ({ projectId }: { projectId: string }) => new Promise(resolve => {
      const list = resolvers.get(projectId) ?? [];
      list.push(rows => resolve(rows));
      resolvers.set(projectId, list);
    }),
  });
  const { view, click, close } = mount(<MemorySettingsPane activeProjectId="p1" initialSubTab="facts"
    projects={[{ id: 'p1', name: '项目甲', rootPath: '/p1' } as Project, { id: 'p2', name: '项目乙', rootPath: '/p2' } as Project]}
    initialEntries={{ items: [entry], total: 1, page: 1, pageSize: 20 }} />, env);
  try {
    await view.settle(env);
    await click('全部范围');
    await click('项目甲');
    await view.settle(env);
    // 项目甲第一笔慢请求在途时切到项目乙
    expect(resolvers.get('p1') ?? []).toHaveLength(1);
    const scopeBtn = findElements(view.tree, el => el.type === 'button' && Boolean(el.props['aria-label']) && extractNodeText(el).includes('项目甲'))[0]!;
    (scopeBtn.props.onClick as () => void)();
    await view.settle(env);
    await click('项目乙');
    await view.settle(env);
    expect((resolvers.get('p2') ?? []).length).toBeGreaterThanOrEqual(1);
    const bList = resolvers.get('p2')!;
    bList[bList.length - 1]!([{ projectId: 'p2', entryId: 'a', mode: 'override', summary: 'B_BADGE_ONLY', revision: 'b1', updatedAt: '2026-01-01T00:00:00.000Z' }]);
    await view.settle(env);
    expect(extractNodeText(view.tree)).toContain('B_BADGE_ONLY');
    // 甲的旧请求迟到回包绝不能出现在乙页面
    const aList = resolvers.get('p1')!;
    aList[aList.length - 1]!([{ projectId: 'p1', entryId: 'a', mode: 'override', summary: 'A_LATE_SHOULD_NOT_SHOW', revision: 'a1', updatedAt: '2026-01-01T00:00:00.000Z' }]);
    await view.settle(env);
    expect(extractNodeText(view.tree)).not.toContain('A_LATE_SHOULD_NOT_SHOW');
    expect(extractNodeText(view.tree)).toContain('B_BADGE_ONLY');
  } finally { close(); }
});

test('背景重读期间保留未保存例外草稿输入框不卸载，写失败后草稿仍在', async () => {
  const rows: Array<Record<string, unknown>> = [];
  let holdRead = false;
  let releaseRead!: () => void;
  const set = vi.fn(async () => { throw new Error('transient save fault'); });
  const env = new FakeBrowserEnv({
    memoryGetStatus: async () => ({ memoryProtectionUnavailable: false }),
    memoryListProjectOverrides: async () => {
      if (holdRead) await new Promise<void>(r => { releaseRead = r; });
      return rows;
    },
    memorySetProjectOverride: set,
  });
  const { view, click, close } = mount(<MemorySettingsPane activeProjectId="p" initialSubTab="facts"
    projects={[{ id: 'p', name: '项目甲', rootPath: '/project' } as Project]}
    initialEntries={{ items: [entry], total: 1, page: 1, pageSize: 20 }} />, env);
  try {
    await view.settle(env);
    await click('全部范围');
    await click('项目甲');
    await view.settle(env);
    await click('例外摘要');
    const field = () => findElements(view.tree, el => el.props['aria-label'] === '例外摘要')[0];
    expect(field()).toBeDefined();
    (field()!.props.onChange as (e: unknown) => void)({ target: { value: '未保存草稿内容' } });
    await view.settle(env);

    // 保存失败触发 finally 重读，将重读挂起期间草稿输入框不得从 DOM 卸载
    holdRead = true;
    await click('应用例外');
    expect(field(), '重读挂起期间草稿 input 仍在组件树中').toBeDefined();
    expect(field()!.props.value).toBe('未保存草稿内容');
    releaseRead();
    await view.settle(env);
    await view.settle(env);
    expect(field()).toBeDefined();
    expect(field()!.props.value).toBe('未保存草稿内容');
    expect(rows).toHaveLength(0);
  } finally { close(); }
});

test.each(['facts', 'episodes'] as const)('%s 项目草稿跨条保留，冲突不覆盖，回执只确认提交的文本', async tab => {
  const layer = tab === 'facts' ? 'fact' as const : 'episode' as const;
  const items = [{ ...entry, layer }, { ...entry, layer, id: 'b', title: '对照条目', summary: '另一条' }];
  let rows: Array<Record<string, unknown>> = [];
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const save = vi.fn(async (input: { expectedVersion: string | null; summary: string }) => {
    if (input.summary === '初稿') throw new Error('write unavailable');
    if (input.summary === '冲突稿') {
      rows = [{ projectId: 'p', entryId: 'a', mode: 'override', revision: 'remote', summary: '外部更新' }];
      throw new Error('stale');
    }
    if (input.expectedVersion !== (rows[0]?.revision ?? null)) throw new Error('stale');
    if (input.summary === '第二稿') await held;
    rows = [{ ...input, revision: 'saved-' + input.summary }];
    return rows[0];
  });
  const env = new FakeBrowserEnv({
    memoryGetStatus: async () => ({ memoryProtectionUnavailable: false }),
    memoryListProjectOverrides: async () => rows,
    memorySetProjectOverride: save,
  });
  const { view, click, close } = mount(<MemorySettingsPane activeProjectId="p" initialSubTab={tab}
    projects={[{ id: 'p', name: '项目甲', rootPath: '/project' } as Project]}
    initialEntries={{ items, total: 2, page: 1, pageSize: 20 }} />, env);
  const field = () => findElements(view.tree, el => el.props['aria-label'] === '例外摘要')[0];
  const type = async (value: string) => {
    (field()!.props.onChange as (e: unknown) => void)({ target: { value } });
    await view.settle(env);
  };
  const text = () => extractNodeText(view.tree);
  try {
    await view.settle(env);
    await click('全部范围');
    await click('项目甲');
    await click('例外摘要');
    await type('初稿');
    await click('应用例外');
    expect(rows).toHaveLength(0);
    expect(field()?.props.value).toBe('初稿');
    expect(text()).toContain('未能保存');
    await type('冲突稿');
    await click('应用例外');
    expect(text()).toContain('外部更新');
    expect(field()?.props.value).toBe('冲突稿');
    expect(text()).toContain('例外已变化');
    await click('对照条目');
    expect(field()).toBeUndefined();
    await click('迁移规范');
    expect(field()?.props.value).toBe('冲突稿');
    expect(save).toHaveBeenCalledTimes(2);
    await type('第二稿');
    await click('用草稿替换当前例外');
    expect(save.mock.calls[2]![0].expectedVersion).toBe('remote');
    await type('第三稿');
    release();
    await view.settle(env);
    await view.settle(env);
    expect(rows[0]?.summary).toBe('第二稿');
    expect(field()?.props.value).toBe('第三稿');
    expect(text()).toContain('尚未保存');
    await click('应用例外');
    expect(save.mock.calls[3]![0].expectedVersion).toBe('saved-第二稿');
    expect(rows[0]?.summary).toBe('第三稿');
    expect(field()).toBeUndefined();
    expect(findElements(view.tree, el => el.props.role === 'alert')).toHaveLength(0);
  } finally { release(); close(); }
});


type OverrideFixtureRow = {
  projectId: string; entryId: string; mode: 'disabled' | 'override';
  summary?: string; revision?: string; updatedAt: string;
};

function mountOverrideHarness(opts: {
  items?: MemoryEntry[];
  projects?: Project[];
  initialOverrides?: OverrideFixtureRow[];
  onSet?: (input: { projectId: string; entryId: string; mode: 'disabled' | 'override'; summary?: string; expectedVersion: string | null }) => Promise<void> | void;
  onClear?: (input: { projectId: string; entryId: string; expectedVersion: string }) => Promise<void> | void;
  failList?: () => boolean;
} = {}) {
  let rows: OverrideFixtureRow[] = (opts.initialOverrides ?? []).map(r => ({ ...r }));
  let seq = 0;
  let notify: ((ev: { type: string }) => void) | null = null;
  const items = opts.items ?? [entry, { ...entry, id: 'b', title: '对照条目', summary: '另一条' }];
  const projects = opts.projects ?? [{ id: 'p', name: '项目甲', rootPath: '/p' } as Project];
  const setFn = vi.fn(async (input: { projectId: string; entryId: string; mode: 'disabled' | 'override'; summary?: string; expectedVersion: string | null }) => {
    if (opts.onSet) await opts.onSet(input);
    const idx = rows.findIndex(r => r.projectId === input.projectId && r.entryId === input.entryId);
    const cur = rows[idx];
    if (input.expectedVersion !== (cur ? (cur.revision ?? cur.updatedAt) : null)) throw new Error('stale set');
    const next: OverrideFixtureRow = {
      projectId: input.projectId, entryId: input.entryId, mode: input.mode, summary: input.summary,
      updatedAt: '2026-12-30T01:00:00.000Z', revision: 'rev-' + (++seq),
    };
    if (idx >= 0) rows.splice(idx, 1);
    rows.push(next);
    return { ...next };
  });
  const clearFn = vi.fn(async (input: { projectId: string; entryId: string; expectedVersion: string }) => {
    if (opts.onClear) await opts.onClear(input);
    const idx = rows.findIndex(r => r.projectId === input.projectId && r.entryId === input.entryId);
    const cur = rows[idx];
    if (!cur || (cur.revision ?? cur.updatedAt) !== input.expectedVersion) throw new Error('stale clear');
    rows.splice(idx, 1);
  });
  const env = new FakeBrowserEnv({
    memoryGetStatus: async () => ({ memoryProtectionUnavailable: false }),
    memoryGetConfig: async () => null,
    memoryListProfiles: async () => ({ items: [], total: 0, page: 1, pageSize: 20 }),
    memoryListHandoffs: async () => [],
    memoryListJournal: async () => [],
    memoryListEntries: async (q: { layer?: string; query?: string } = {}) => {
      let list = items.filter(e => e.status === 'active');
      if (q.layer === 'facts_and_experience') list = list.filter(e => e.layer !== 'episode');
      else if (q.layer === 'episode' || q.layer === 'episodic') list = list.filter(e => e.layer === 'episode');
      else if (q.layer) list = list.filter(e => e.layer === q.layer);
      if (q.query) list = list.filter(e => (e.title + e.summary).toLowerCase().includes(q.query!.toLowerCase()));
      return { items: list, total: list.length, page: 1, pageSize: 20 };
    },
    memoryListProjectOverrides: async ({ projectId }: { projectId: string }) => {
      if (opts.failList?.()) throw new Error('overrides read failed');
      return rows.filter(r => r.projectId === projectId).map(r => ({ ...r }));
    },
    memorySetProjectOverride: setFn,
    memoryClearProjectOverride: clearFn,
    memorySubscribe: (fn: (ev: { type: string }) => void) => { notify = fn; return () => { notify = null; }; },
  });
  const { view } = mount(<MemorySettingsPane activeProjectId={projects[0]!.id} initialSubTab="facts"
    projects={projects} />, env);

  const walkVisible = (node: unknown, hidden: boolean, out: Array<{ el: React.ReactElement<Record<string, unknown>> }>) => {
    if (node === null || node === undefined || typeof node !== 'object') return;
    if (Array.isArray(node)) { for (const child of node) walkVisible(child, hidden, out); return; }
    const el = node as React.ReactElement<Record<string, unknown>>;
    const h = hidden || el.props?.hidden === true;
    if (!h) out.push({ el });
    if (el.props?.children !== undefined) walkVisible(el.props.children, h, out);
  };
  const visible = () => {
    const out: Array<{ el: React.ReactElement<Record<string, unknown>> }> = [];
    walkVisible(view.tree, false, out);
    return out.map(x => x.el);
  };
  const settle = async () => { await view.settle(env); };
  const clickVis = async (label: string) => {
    const target = visible()
      .filter(el => typeof el.props.onClick === 'function' && extractNodeText(el).includes(label))
      .sort((a, b) => extractNodeText(a).length - extractNodeText(b).length)[0];
    expect(target, label + ' / ' + extractNodeText(view.tree).slice(0, 400)).toBeDefined();
    (target!.props.onClick as () => void)();
    await settle();
  };
  const field = () => visible().find(el => el.type === 'input' && el.props['aria-label'] === '例外摘要');
  const type = async (value: string) => {
    expect(field(), 'draft input before typing').toBeDefined();
    (field()!.props.onChange as (e: unknown) => void)({ target: { value } });
    await settle();
  };
  const alerts = () => visible().filter(el => el.props.role === 'alert').map(el => extractNodeText(el));
  const statuses = () => visible().filter(el => el.props.role === 'status').map(el => extractNodeText(el));
  const selectProject = async (nextName: string) => {
    const trigger = visible().find(el => el.type === 'button' && typeof el.props['aria-label'] === 'string'
      && (extractNodeText(el).includes('项目') || extractNodeText(el).includes('全部范围')));
    expect(trigger).toBeDefined();
    (trigger!.props.onClick as () => void)();
    await settle();
    await clickVis(nextName);
    await settle();
    await settle();
  };
  return {
    view,
    close() { view.unmount(); env.restore(); },
    settle, click: clickVis, field, type, alerts, statuses, selectProject,
    text: () => extractNodeText(view.tree), setFn, clearFn,
    setExternalRows(next: OverrideFixtureRow[]) { rows = next.map(r => ({ ...r })); },
    rows: () => rows.map(r => ({ ...r })),
    emit: (type = 'entry.changed') => { expect(notify).not.toBeNull(); notify!({ type }); },
  };
}

test('冲突态下替换写失败且版本未变仍提示未保存，显式重试成功后才清除', async () => {
  let failWrite = true;
  const h = mountOverrideHarness({
    onSet: async () => { if (failWrite) throw new Error('write quota fault'); },
  });
  try {
    await h.settle();
    await h.click('全部范围');
    await h.click('项目甲');
    await h.click('例外摘要');
    await h.type('本地草稿A');
    h.setExternalRows([{ projectId: 'p', entryId: 'a', mode: 'override', summary: '外部版本A', revision: 'rb1', updatedAt: '2026-12-30T00:00:01Z' }]);
    h.emit();
    await h.settle();
    expect(h.alerts().some(a => a.includes('例外已变化'))).toBe(true);
    expect(h.alerts().some(a => a.includes('未能保存'))).toBe(false);

    await h.click('用草稿替换当前例外');
    await h.settle();
    expect(h.setFn).toHaveBeenCalledTimes(1);
    expect(h.rows()[0]?.summary).toBe('外部版本A'); // 磁盘未变与拒绝写入成对
    expect(h.field()?.props.value).toBe('本地草稿A');
    expect(h.text()).toContain('外部版本A');
    expect(h.alerts().some(a => a.includes('未能保存'))).toBe(true);

    failWrite = false;
    await h.click('用草稿替换当前例外');
    await h.settle();
    expect(h.setFn).toHaveBeenLastCalledWith(expect.objectContaining({ expectedVersion: 'rb1', summary: '本地草稿A' }));
    expect(h.rows()[0]?.summary).toBe('本地草稿A');
    expect(h.field()).toBeUndefined();
    expect(h.alerts()).toHaveLength(0);
  } finally { h.close(); }
});

test('冲突态下撤回例外失败仍提示未撤回且原例外仍在，重试撤回成功清除', async () => {
  let failClear = true;
  const h = mountOverrideHarness({
    onClear: async () => { if (failClear) throw new Error('clear refused'); },
  });
  try {
    await h.settle();
    await h.click('全部范围');
    await h.click('项目甲');
    await h.click('例外摘要');
    await h.type('冲突中的草稿C');
    h.setExternalRows([{ projectId: 'p', entryId: 'a', mode: 'override', summary: '外部例外C', revision: 'rc1', updatedAt: '2026-12-30T00:00:01Z' }]);
    h.emit();
    await h.settle();
    expect(h.alerts().some(a => a.includes('例外已变化'))).toBe(true);

    await h.click('撤回例外');
    await h.settle();
    expect(h.clearFn).toHaveBeenCalledTimes(1);
    expect(h.rows()).toHaveLength(1);
    expect(h.text()).toContain('外部例外C');
    expect(h.field()?.props.value).toBe('冲突中的草稿C');
    expect(h.alerts().some(a => a.includes('未能撤回'))).toBe(true);

    failClear = false;
    await h.click('撤回例外');
    await h.settle();
    expect(h.rows()).toHaveLength(0);
    expect(h.field()?.props.value).toBe('冲突中的草稿C'); // 撤回已存例外不清未提交草稿
    expect(h.alerts()).toHaveLength(0);
  } finally { h.close(); }
});

test('局部停用失败明确提示未能停用，重试成功后恢复局部停用', async () => {
  let failDisable = true;
  const h = mountOverrideHarness({
    onSet: async input => { if (failDisable && input.mode === 'disabled') throw new Error('disable fault'); },
  });
  try {
    await h.settle();
    await h.click('全部范围');
    await h.click('项目甲');
    await h.click('本项目停用');
    await h.settle();
    expect(h.rows()).toHaveLength(0);
    expect(h.alerts().some(a => a.includes('未能停用'))).toBe(true);
    failDisable = false;
    await h.click('本项目停用');
    await h.settle();
    expect(h.rows()[0]?.mode).toBe('disabled');
    expect(h.text()).toContain('局部例外 · 本项目停用');
    expect(h.alerts()).toHaveLength(0);
  } finally { h.close(); }
});

test('保存失败随后重读也失败时只读恢复入口有效：原版本未变恢复后仍提示写失败且不自动补写', async () => {
  let failWrite = true;
  let failRead = false;
  const h = mountOverrideHarness({
    onSet: async () => { if (failWrite) throw new Error('write unavailable'); },
    failList: () => failRead,
  });
  try {
    await h.settle();
    await h.click('全部范围');
    await h.click('项目甲');
    await h.click('例外摘要');
    await h.type('待重试草稿M');
    failRead = true;
    await h.click('应用例外');
    await h.settle();
    expect(h.setFn).toHaveBeenCalledTimes(1);
    expect(h.rows()).toHaveLength(0);
    expect(h.field()?.props.value).toBe('待重试草稿M');
    expect(h.text()).toContain('暂时无法读取');
    const blockedSaveBtn = findElements(h.view.tree, el => el.type === 'button' && extractNodeText(el) === '应用例外')[0];
    expect(blockedSaveBtn?.props.disabled).toBe(true);
    (blockedSaveBtn!.props.onClick as () => void)();
    await h.settle();
    expect(h.setFn).toHaveBeenCalledTimes(1); // 读取未知时即使触发按钮回调也不发写

    failRead = false;
    await h.click('重新读取');
    await h.settle();
    expect(h.setFn).toHaveBeenCalledTimes(1); // 只读恢复未触发补写
    expect(h.rows()).toHaveLength(0);
    expect(h.alerts().some(a => a.includes('未能保存'))).toBe(true);

    failWrite = false;
    await h.click('应用例外');
    await h.settle();
    expect(h.rows()[0]?.summary).toBe('待重试草稿M');
    expect(h.alerts()).toHaveLength(0);
  } finally { h.close(); }
});

test('保存中继续输入并切换条目，迟到成功回执只确认原条提交稿且不清另一条草稿', async () => {
  let release!: () => void;
  const held = new Promise<void>(r => { release = r; });
  const h = mountOverrideHarness({
    onSet: async input => { if (input.summary === 'A第一稿') await held; },
  });
  try {
    await h.settle();
    await h.click('全部范围');
    await h.click('项目甲');
    await h.click('例外摘要');
    await h.type('A第一稿');
    await h.click('应用例外');
    expect(h.setFn).toHaveBeenCalledTimes(1);
    expect(h.rows()).toHaveLength(0); // 前提：首稿尚未落盘
    await h.type('A第一稿加字');

    await h.click('对照条目');
    await h.click('例外摘要');
    await h.type('B独立草稿');
    release();
    await h.settle();
    await h.settle();
    expect(h.rows().find(r => r.entryId === 'a')?.summary).toBe('A第一稿');
    const revAfterFirst = h.rows().find(r => r.entryId === 'a')?.revision;
    expect(revAfterFirst).toBeDefined();
    expect(h.field()?.props.value).toBe('B独立草稿');

    await h.click('迁移规范');
    await h.settle();
    expect(h.field()?.props.value).toBe('A第一稿加字');
    expect(h.statuses().some(s => s.includes('尚未保存'))).toBe(true);
    await h.click('应用例外');
    await h.settle();
    expect(h.setFn.mock.calls[1]![0].expectedVersion).toBe(revAfterFirst);
    expect(h.rows().find(r => r.entryId === 'a')?.summary).toBe('A第一稿加字');
    expect(h.field()).toBeUndefined();
  } finally { release(); h.close(); }
});

test('冲突后替换前发生第三次并发修改时拒绝覆盖，重读展示第三方新值并保留草稿', async () => {
  const h = mountOverrideHarness();
  try {
    await h.settle();
    await h.click('全部范围');
    await h.click('项目甲');
    await h.click('例外摘要');
    await h.type('我的保留草稿');
    h.setExternalRows([{ projectId: 'p', entryId: 'a', mode: 'override', summary: 'B版本', revision: 'vB', updatedAt: '2026-12-30T00:00:01Z' }]);
    h.emit();
    await h.settle();
    expect(h.text()).toContain('B版本');

    // 第三方 C 在 A 点击替换前推进版本但不发事件，A 仍按旧认知版本发出请求被宿主拒绝
    h.setExternalRows([{ projectId: 'p', entryId: 'a', mode: 'override', summary: 'C第三方版本', revision: 'vC', updatedAt: '2026-12-30T00:00:02Z' }]);
    await h.click('用草稿替换当前例外');
    await h.settle();
    expect(h.rows()[0]?.summary).toBe('C第三方版本');
    expect(h.text()).toContain('C第三方版本');
    expect(h.field()?.props.value).toBe('我的保留草稿');

    await h.click('用草稿替换当前例外');
    await h.settle();
    expect(h.setFn.mock.calls[1]![0].expectedVersion).toBe('vC');
    expect(h.rows()[0]?.summary).toBe('我的保留草稿');
    expect(h.field()).toBeUndefined();
    expect(h.alerts()).toHaveLength(0);
  } finally { h.close(); }
});

test('不同项目相同 entryId 的草稿与失败提示隔离，切换项目返回后各自恢复', async () => {
  const h = mountOverrideHarness({
    items: [entry],
    projects: [{ id: 'p1', name: '项目甲', rootPath: '/p1' } as Project, { id: 'p2', name: '项目乙', rootPath: '/p2' } as Project],
    onSet: async input => { if (input.projectId === 'p1') throw new Error('p1 denied'); },
  });
  // activeProjectId prop is projects[0] ('p1'), scope picker labels carry project names
  try {
    await h.settle();
    await h.click('全部范围');
    await h.click('项目甲');
    await h.settle();
    await h.click('例外摘要');
    await h.type('甲项目草稿');
    await h.click('应用例外');
    expect(h.alerts().some(a => a.includes('未能保存'))).toBe(true);

    await h.selectProject('项目乙');
    expect(h.field()).toBeUndefined();
    expect(h.text()).not.toContain('甲项目草稿');
    await h.click('例外摘要');
    await h.type('乙项目草稿');

    await h.selectProject('项目甲');
    expect(h.field()?.props.value).toBe('甲项目草稿');
    expect(h.alerts().some(a => a.includes('未能保存'))).toBe(true);

    await h.selectProject('项目乙');
    expect(h.field()?.props.value).toBe('乙项目草稿');
  } finally { h.close(); }
});
