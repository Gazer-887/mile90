import { notifyHostSettingsSaved, persistSettingsOrThrow, watchHostSettingsSaved } from '@renderer/services/host-bridge';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { DEFAULT_HOST_APP_SETTINGS, OUTPUT_MOTION_PRESETS, type OutputMotionSettings } from '@shared/desktop';
import type { FileChange, Message } from '@shared/contracts';
import { deriveWorkingPhase, TimelineList } from '@renderer/components/chat/TimelineList';
import { WorkingStatusTicker } from '@renderer/components/chat/WorkingStatusTicker';
import { SafeTextRenderer } from '@renderer/components/common/SafeTextRenderer';
import { appearanceDraftEqual, mergeAppearanceDraft } from '@renderer/components/settings/sections/appearance-draft';
import app from '../../src/renderer/src/App.tsx?raw';
import conversation from '../../src/renderer/src/components/chat/DetachedConversationWindow.tsx?raw';
import workbench from '../../src/renderer/src/components/workbench/DetachedWorkbenchWindow.tsx?raw';
import side from '../../src/renderer/src/components/chat/SideConversationPanel.tsx?raw';
import {
  activeUnmounts, browserFixture, FakeBrowserEnv, findElements, makeMessage, makeTurn, mountReactTree,
} from './plan18-stage2-ui-harness';

const sessionId = 's';
const turnId = 'turn';
const turn = makeTurn(turnId, sessionId, 'running');
const timestamp = (id: string) => id === 'new' ? new Date().toISOString() : turn.startedAt;
const user = (id: string) => makeMessage({ id, sessionId, turnId, role: 'user', content: id, createdAt: timestamp(id) });

it('工具按真实用途分类，未知工具回落处理中', () => {
  const phase = (toolName: string) => deriveWorkingPhase([
    makeMessage({ id: 'tool', sessionId, turnId, role: 'tool', status: 'running', toolName }),
  ], []);
  for (const name of ['read_file', 'write_file', 'edit_file', 'delete_file', 'search_code',
    'list_dir', 'find_files', 'read_tool_output', 'file_history']) expect(phase(name)).toBe('files');
  expect(phase('run_command')).toBe('command');
  expect(phase('ask_user_question')).toBe('reply');
  for (const name of ['browser_open', 'web_search', 'fetch_url']) expect(phase(name)).toBe('web');
  for (const name of ['memory', 'todo_write', 'team', 'schedule', 'subagent', 'mcp_other', 'web_other']) {
    expect(phase(name), name).toBe('working');
  }
});

it('扫光只在首段之前出现，减弱动效保留阶段文字与静态点', () => {
  browserFixture.activeEnv = new FakeBrowserEnv();
  const ticker = (waitingIndicator: OutputMotionSettings['waitingIndicator'], hasFirstChunk = false, reducedMotion = false) =>
    renderToStaticMarkup(<WorkingStatusTicker active phase="working" lastActivityAt={Date.now()}
      waitingIndicator={waitingIndicator} hasFirstChunk={hasFirstChunk} reducedMotion={reducedMotion} />);
  expect(ticker('shimmer')).toContain('working-status-flow');
  expect(ticker('shimmer', true)).not.toContain('working-status-flow');
  expect(ticker('dot')).not.toContain('working-status-flow');
  const muted = [ticker('none'), ticker('shimmer', false, true)];
  const matchMediaSpy = vi.spyOn(window, 'matchMedia').mockReturnValue({ matches: true } as MediaQueryList);
  try {
    muted.push(ticker('shimmer'));
    for (const html of muted) {
      expect(html).toContain('处理中');
      expect(html).toContain('working-status-dot--still');
      expect(html).not.toContain('working-status-flow');
    }
  } finally {
    matchMediaSpy.mockRestore();
  }
});

function count(tree: React.ReactNode, name: string) {
  return findElements(tree, e => String(e.props.className).split(' ').includes(name)).length;
}

it('流式末块从可读透明度入场，追加保持前缀与尾块身份，闭合撤掉动画', async () => {
  const fs = await vi.importActual<{ readFileSync(path: string, encoding: 'utf8'): string }>('node:fs');
  const css = fs.readFileSync('src/renderer/src/styles/app.css', 'utf8');
  browserFixture.activeEnv = new FakeBrowserEnv();
  const render = (text: string, active = true) => <SafeTextRenderer streamFadeActive={active} text={text} />;
  const mounted = mountReactTree(render('第一段\n\n下一'));
  activeUnmounts.push(mounted.unmount);
  expect(count(mounted.tree, 'output-stream-fade')).toBe(1);
  const keys = () => findElements(mounted.tree, e => e.type === 'p').map(e => e.key);
  const first = keys();
  expect(first).toHaveLength(2);
  expect(first[0]).not.toBe(first[1]);
  mounted.update(render('第一段\n\n下一段'));
  expect(keys()).toEqual(first);
  mounted.update(render('第一段\n\n下一段', false));
  expect(count(mounted.tree, 'output-stream-fade')).toBe(0);
  expect(css).toMatch(/@keyframes output-stream-fade\s*\{\s*from\s*\{ opacity: 0\.45;/);
  expect(css).toContain('> :last-child');
});

const change = (id: string): FileChange => ({
  id, sessionId, turnId, callId: id, path: id + '.html', previousPath: null, operation: 'create',
  addedLines: 1, removedLines: 0, patch: null, beforeHash: null, afterHash: null,
  isBinary: false, createdAt: timestamp(id),
});

function timeline(messages: Message[], fileChanges: FileChange[], outputMotion: OutputMotionSettings, reducedMotion = false) {
  return <TimelineList sessionId={sessionId} turns={[turn]} messages={messages} fileChanges={fileChanges}
    approvalAudits={[]} onOpenFileDiff={vi.fn()} onOpenWorkbenchPreview={vi.fn()}
    reducedMotion={reducedMotion} outputMotion={outputMotion} />;
}

it.each([
  ['balanced', false, 1], ['minimal', false, 0], ['balanced', true, 0],
] as const)('历史静止，只播本次新增气泡和成果 %s reduced=%s', (preset, reduced, expected) => {
  const env = new FakeBrowserEnv();
  browserFixture.activeEnv = env;
  const render = (ids: string[]) => timeline(ids.map(user), ids.map(change), OUTPUT_MOTION_PRESETS[preset], reduced);
  const mounted = mountReactTree(render(['old']));
  activeUnmounts.push(mounted.unmount);
  const check = (n: number) => {
    expect(count(mounted.tree, 'output-bubble-enter')).toBe(n);
    expect(count(mounted.tree, 'output-artifact-ready')).toBe(2 * n);
  };
  check(0);
  mounted.update(render(['old', 'new']));
  check(expected);
  env.flushTimers(480);
  mounted.flush();
  check(0);
  mounted.update(render([]));
  mounted.update(render(['old', 'new']));
  check(0);
});

it('同值草稿不脏，合并后修改嵌套对象不串态', () => {
  const base = DEFAULT_HOST_APP_SETTINGS;
  const draft = { ...base, outputMotion: { ...OUTPUT_MOTION_PRESETS.balanced } };
  expect(appearanceDraftEqual(base, draft)).toBe(true);
  const merged = mergeAppearanceDraft(base, draft);
  merged.outputMotion!.waitingIndicator = 'dot';
  expect(draft.outputMotion.waitingIndicator).toBe('shimmer');
  expect(appearanceDraftEqual(merged, draft)).toBe(false);
});

it('逐个入口核对四项偏好传递精确绑定到对应设置源而非占位值', () => {
  const cases = [
    [app, 3, { outputMotion: 'settings.outputMotion', workingStatusStyle: 'settings.workingStatusStyle',
      showTodoCardInTimeline: 'settings.showTodoCardInTimeline', reducedMotion: 'settings.reducedMotion' }],
    [conversation, 1, { outputMotion: 'settings.outputMotion', workingStatusStyle: 'settings.workingStatusStyle',
      showTodoCardInTimeline: 'settings.showTodoCardInTimeline', reducedMotion: 'settings.reducedMotion' }],
    [workbench, 1, { outputMotion: 'settings?.outputMotion', workingStatusStyle: 'settings?.workingStatusStyle',
      showTodoCardInTimeline: 'settings?.showTodoCardInTimeline', reducedMotion: 'settings?.reducedMotion ?? false' }],
    [side, 1, { outputMotion: 'outputMotion', workingStatusStyle: 'workingStatusStyle',
      showTodoCardInTimeline: 'showTodoCardInTimeline', reducedMotion: 'reducedMotion' }],
  ] as const;
  for (const [source, expected, bindings] of cases) {
    const tags = (source.match(/<(?:TimelineList|SideConversationPanel)\s[\s\S]*?\/>/g) ?? [])
      .map(tag => tag.replace(/\s+/g, ' '));
    expect(tags).toHaveLength(expected);
    for (const tag of tags) {
      for (const [key, expr] of Object.entries(bindings)) {
        expect(tag, `${key} 绑定表达式`).toContain(`${key}={${expr}}`);
      }
    }
  }
  expect(conversation).toContain('watchHostSettingsSaved(refresh)');
  expect(workbench).toContain('watchHostSettingsSaved(refreshTheme)');
});
it('跨窗口保存时，同值动效不覆盖宿主，变化才发送', async () => {
  const updateSettings = vi.fn(async (patch: Partial<typeof DEFAULT_HOST_APP_SETTINGS>) =>
    ({ ...DEFAULT_HOST_APP_SETTINGS, ...patch }));
  browserFixture.activeEnv = new FakeBrowserEnv({ updateSettings });
  const save = (outputMotion: OutputMotionSettings) =>
    persistSettingsOrThrow({ ...DEFAULT_HOST_APP_SETTINGS, outputMotion }, DEFAULT_HOST_APP_SETTINGS);
  await save({ ...OUTPUT_MOTION_PRESETS.balanced });
  expect(updateSettings).toHaveBeenCalledTimes(1);
  expect(updateSettings.mock.calls[0][0]).not.toHaveProperty('outputMotion');
  await save(OUTPUT_MOTION_PRESETS.minimal);
  expect(updateSettings.mock.calls[1][0].outputMotion).toEqual(OUTPUT_MOTION_PRESETS.minimal);
});

it('异步历史、前插、切换会话与首发交接不重播', () => {
  browserFixture.activeEnv = new FakeBrowserEnv();
  const render = (ids: string[]) => timeline(ids.map(user), [], OUTPUT_MOTION_PRESETS.balanced);
  const mounted = mountReactTree(render([]));
  activeUnmounts.push(mounted.unmount);
  mounted.update(render(['old']));
  expect(count(mounted.tree, 'output-bubble-enter')).toBe(0);
  mounted.update(render(['older', 'old']));
  expect(count(mounted.tree, 'output-bubble-enter')).toBe(0);
  mounted.update(timeline([user('older'), user('old'), user('delayed')], [change('delayed')], OUTPUT_MOTION_PRESETS.balanced));
  expect(count(mounted.tree, 'output-artifact-ready')).toBe(0);
  expect(count(mounted.tree, 'output-bubble-enter')).toBe(0);
  mounted.update(render([]));
  mounted.update(React.cloneElement(render(['new']), { revealFirstMessage: true }));
  expect(count(mounted.tree, 'output-bubble-enter')).toBe(0);
  const other = { ...user('other'), sessionId: 'other' };
  mounted.update(<TimelineList sessionId="other" turns={[makeTurn(turnId, 'other')]} messages={[other]}
    fileChanges={[]} approvalAudits={[]} onOpenFileDiff={vi.fn()} />);
  expect(count(mounted.tree, 'output-bubble-enter')).toBe(0);
});

it('首段撤扫光，GenUI 只在完成时亮一次，重读同一消息保持静止', () => {
  const env = new FakeBrowserEnv();
  browserFixture.activeEnv = env;
  const render = (status: 'running' | 'completed', content: string) => timeline([
    user('question'), makeMessage({ id: 'answer', turnId, sessionId, status, role: 'assistant', content }),
  ], [], OUTPUT_MOTION_PRESETS.balanced);
  const mounted = mountReactTree(render('running', ''));
  activeUnmounts.push(mounted.unmount);
  expect(count(mounted.tree, 'working-status-flow')).toBe(1);
  mounted.update(render('running', '内容'));
  expect(count(mounted.tree, 'working-status-flow')).toBe(0);
  expect(count(mounted.tree, 'output-stream-fade')).toBe(1);
  const content = '~~~dsh-ui\n{"title":"资料","items":[{"type":"text","content":"内容"}]}\n~~~';
  mounted.update(render('completed', content));
  expect(count(mounted.tree, 'output-stream-fade')).toBe(0);
  expect(count(mounted.tree, 'output-genui-ready')).toBe(1);
  expect(findElements(mounted.tree, el => el.props['data-genui-ready'] === true)).toHaveLength(1);
  env.flushTimers(480);
  mounted.update(render('completed', content));
  expect(count(mounted.tree, 'output-genui-ready')).toBe(0);
});

it('批注走原偏移路径，动效开关不改变文本或标记', () => {
  browserFixture.activeEnv = new FakeBrowserEnv();
  const markup = (active: boolean) => renderToStaticMarkup(<SafeTextRenderer text={'第一段\n\n第二段'}
    annotations={[{ messageId: 'm', id: 'a', index: 1, excerpt: '第二段', comment: '核对' }]}
    streamFadeActive={active} />);
  expect(markup(false)).toContain('data-annotation');
  expect(markup(true)).toBe(markup(false));
});

it('清空后恢复列表不整屏重播气泡，随后真实新发仍播（成对断言）', () => {
  browserFixture.activeEnv = new FakeBrowserEnv();
  const freshUser = (id: string) => makeMessage({
    id, sessionId, turnId, role: 'user', content: id, createdAt: new Date().toISOString(),
  });
  const render = (msgs: Message[]) => timeline(msgs, [], OUTPUT_MOTION_PRESETS.balanced);
  const mounted = mountReactTree(render([user('old')]));
  activeUnmounts.push(mounted.unmount);
  mounted.update(render([]));
  mounted.update(render([freshUser('reloaded-1'), freshUser('reloaded-2')]));
  expect(count(mounted.tree, 'output-bubble-enter')).toBe(0);
  expect(count(mounted.tree, 'output-artifact-ready')).toBe(0);
  mounted.update(render([freshUser('reloaded-1'), freshUser('reloaded-2'), freshUser('fresh-live')]));
  expect(count(mounted.tree, 'output-bubble-enter')).toBe(1);
});

it('成果轻亮只落在文件成果胶囊与预览标记，不框过程标题整行也不亮手动保存', () => {
  browserFixture.activeEnv = new FakeBrowserEnv();
  const manualA: FileChange = { ...change('manual-a'), callId: 'manual:save-a', path: 'manual-a.txt' };
  const render = (fileChanges: FileChange[]) => (
    <TimelineList sessionId={sessionId} turns={[turn]} messages={[user('q')]}
      fileChanges={fileChanges} approvalAudits={[]} onOpenFileDiff={vi.fn()} onOpenWorkbenchPreview={vi.fn()}
      outputMotion={OUTPUT_MOTION_PRESETS.balanced} />
  );
  const mounted = mountReactTree(render([]));
  activeUnmounts.push(mounted.unmount);
  const manualB: FileChange = { ...change('manual-b'), callId: 'manual:save-b', path: 'manual-b.txt' };
  mounted.update(render([manualA, manualB]));
  expect(count(mounted.tree, 'output-artifact-ready')).toBe(0);
  const fresh: FileChange = { ...change('fresh-file'), createdAt: new Date().toISOString() };
  mounted.update(render([manualA, manualB, fresh]));
  const glowing = findElements(mounted.tree,
    e => String(e.props.className).split(' ').includes('output-artifact-ready'));
  expect(glowing).toHaveLength(2);
  expect(glowing.some(e => e.props['data-ink'] === 'pine')).toBe(true);
  expect(glowing.every(e => !String(e.props.className).includes('gap-x-2'))).toBe(true);
});

it('流式实例追加批注时块位置 key 不跳变、撤掉淡入类且批注正常渲染', () => {
  browserFixture.activeEnv = new FakeBrowserEnv();
  const mounted = mountReactTree(<SafeTextRenderer streamFadeActive text={'第一段\n\n第二'} />);
  activeUnmounts.push(mounted.unmount);
  const keys = () => findElements(mounted.tree, e => e.type === 'p').map(e => e.key);
  expect(keys()).toEqual(['stream-0', 'stream-1']);
  mounted.update(<SafeTextRenderer streamFadeActive text={'第一段\n\n第二'}
    annotations={[{ messageId: 'm', id: 'a', index: 1, excerpt: '第二', comment: '核对' }]} />);
  expect(keys()).toEqual(['stream-0', 'stream-1']);
  expect(count(mounted.tree, 'output-stream-fade')).toBe(0);
  expect(findElements(mounted.tree, e => Object.keys(e.props).some(k => k.startsWith('data-annotation'))).length)
    .toBeGreaterThan(0);
});

it('新增动效关键帧只动 transform/opacity 且受系统与 DOM 减弱动效双重门控', async () => {
  const fs = await vi.importActual<{ readFileSync(path: string, encoding: 'utf8'): string }>('node:fs');
  const css = fs.readFileSync('src/renderer/src/styles/app.css', 'utf8');
  for (const name of ['output-bubble-enter', 'output-stream-fade', 'output-artifact-ready']) {
    const match = new RegExp(`@keyframes ${name}\\s*\\{([\\s\\S]*?)\\n\\}`).exec(css);
    expect(match, name).not.toBeNull();
    const body = match![1];
    expect(body).not.toMatch(/\b(width|height|top|left|bottom|right|margin|padding|box-shadow)\s*:/);
    expect(body).toMatch(/opacity\s*:/);
  }
  const section = css.slice(css.indexOf('@keyframes output-bubble-enter'), css.indexOf('.working-status-ticker {'));
  const media = section.slice(section.indexOf('@media (prefers-reduced-motion: no-preference)'));
  const rules = media.match(/[^{}]+\{[^{}]*\}/g) ?? [];
  expect(rules.length).toBeGreaterThanOrEqual(4);
  for (const rule of rules) expect(rule).toContain(':not([data-reduced-motion="true"] *)');
});

it('跨窗设置失效信号先落盘后广播、忽略本实例自触发、退订与降级 storage 均可靠', async () => {
  class FakeBroadcastChannel {
    static instances = new Set<FakeBroadcastChannel>();
    onmessage: ((ev: MessageEvent) => void) | null = null;
    closed = false;
    constructor(public name: string) { FakeBroadcastChannel.instances.add(this); }
    postMessage(data: unknown) {
      for (const peer of [...FakeBroadcastChannel.instances]) {
        if (peer !== this && !peer.closed && peer.name === this.name) peer.onmessage?.({ data } as MessageEvent);
      }
    }
    close() { this.closed = true; FakeBroadcastChannel.instances.delete(this); }
  }
  browserFixture.activeEnv = new FakeBrowserEnv();
  const originalAdd = window.addEventListener;
  try {
    vi.stubGlobal('BroadcastChannel', FakeBroadcastChannel);
    const localRefresh = vi.fn();
    const unwatchLocal = watchHostSettingsSaved(localRefresh);
    // 本模块发出的失效信号带本实例 token：本窗自身 watcher 不重读，外部窗口 watcher 收到。
    notifyHostSettingsSaved();
    expect(localRefresh).not.toHaveBeenCalled();
    const external = new FakeBroadcastChannel('jsll:settings-saved');
    external.postMessage({ token: 'other-window' });
    expect(localRefresh).toHaveBeenCalledTimes(1);
    unwatchLocal();
    external.postMessage({ token: 'other-window' });
    expect(localRefresh).toHaveBeenCalledTimes(1);
    external.close();

    // persistSettingsOrThrow 必须先 await 宿主写入成功再发广播。
    let hostWriteDone = false;
    const remoteSawPersisted: boolean[] = [];
    const peerChannel = new FakeBroadcastChannel('jsll:settings-saved');
    peerChannel.onmessage = () => { remoteSawPersisted.push(hostWriteDone); };
    browserFixture.activeEnv = new FakeBrowserEnv({
      updateSettings: vi.fn(async (patch: Record<string, unknown>) => {
        expect(hostWriteDone).toBe(false);
        hostWriteDone = true;
        return { ...DEFAULT_HOST_APP_SETTINGS, ...patch };
      }),
    });
    await persistSettingsOrThrow(
      { ...DEFAULT_HOST_APP_SETTINGS, outputMotion: OUTPUT_MOTION_PRESETS.minimal },
      DEFAULT_HOST_APP_SETTINGS,
    );
    expect(remoteSawPersisted).toEqual([true]);
    peerChannel.close();

    // BroadcastChannel 构造抛错时降级 storage 事件，只响应固定 key 且退订移除监听。
    FakeBroadcastChannel.instances.clear();
    vi.stubGlobal('BroadcastChannel', class {
      constructor() { throw new Error('BroadcastChannel disabled'); }
    });
    let storageListener: ((event: StorageEvent) => void) | null = null;
    const originalRemove = window.removeEventListener;
    window.addEventListener = ((type: string, listener: (event: StorageEvent) => void) => {
      if (type === 'storage') storageListener = listener;
    }) as typeof window.addEventListener;
    window.removeEventListener = ((type: string, listener: (event: StorageEvent) => void) => {
      if (type === 'storage' && storageListener === listener) storageListener = null;
    }) as typeof window.removeEventListener;
    try {
      const fallbackRefresh = vi.fn();
      const unwatchFallback = watchHostSettingsSaved(fallbackRefresh);
      expect(storageListener).not.toBeNull();
      const activeListener = storageListener!;
      activeListener({ key: 'unrelated-key', newValue: '{}' } as StorageEvent);
      expect(fallbackRefresh).not.toHaveBeenCalled();
      activeListener({
        key: 'jsll:settings-saved-invalidated', newValue: JSON.stringify({ token: 'other-window' }),
      } as StorageEvent);
      expect(fallbackRefresh).toHaveBeenCalledTimes(1);
      unwatchFallback();
      expect(storageListener).toBeNull();
    } finally {
      window.removeEventListener = originalRemove;
    }
  } finally {
    window.addEventListener = originalAdd;
    FakeBroadcastChannel.instances.clear();
    vi.unstubAllGlobals();
  }
});
