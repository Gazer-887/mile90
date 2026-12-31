import {
  activeUnmounts, browserFixture, extractNodeText, FakeBrowserEnv, findElements, mountReactTree,
} from './plan18-stage2-ui-harness';
import React, { useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import type { UserQuestionRequest } from '@shared/contracts';
import type { PluginSlotItem } from '@renderer/components/plugins/PluginSlotRenderer';
import { QuestionCard } from '@renderer/components/chat/QuestionCard';
import { ComposerVoiceButton } from '@renderer/components/chat/ComposerVoiceButton';
import { WorkbenchHomeCards } from '@renderer/components/workbench/WorkbenchHomeCards';
import { t } from '@shared/i18n/index.js';
import {
  notifyWorkbenchPins, updateWorkbenchPinnedCards, watchWorkbenchPins, persistSettingsOrThrow, sanitizeSettings,
} from '@renderer/services/host-bridge';
import {
  DEFAULT_WORKBENCH_PINNED_CARDS, WORKBENCH_STARTER_TAB_KINDS, workbenchTabDisplayTitle,
  type WorkbenchStarterTabKind,
} from '@shared/workbench-window';
import right from '../../src/renderer/src/components/workbench/RightWorkbench.tsx?raw';
import content from '../../src/renderer/src/components/workbench/WorkbenchTabContent.tsx?raw';
import appSource from '../../src/renderer/src/App.tsx?raw';
import detachedSource from '../../src/renderer/src/components/workbench/DetachedWorkbenchWindow.tsx?raw';
import sideSource from '../../src/renderer/src/components/chat/SideConversationPanel.tsx?raw';

const cancel = vi.hoisted(() => vi.fn());
vi.mock('@renderer/services/voice-recorder', () => ({
  VoiceRecorder: class {
    async start() {}
    async stop() { return { samples: [1], sampleRate: 16000 }; }
    cancel = cancel;
    getLevel() { return 0; }
  },
}));
afterEach(() => { vi.restoreAllMocks(); cancel.mockClear(); });

type Mounted = ReturnType<typeof mountReactTree>;
function mount(element: React.ReactElement) {
  const view = mountReactTree(element);
  activeUnmounts.push(view.unmount);
  return view;
}
function buttons(view: Mounted) {
  return findElements(view.tree, (el) => el.type === 'button');
}
function button(view: Mounted, text: string) {
  const match = buttons(view).find((el) =>
    extractNodeText(el.props.children as React.ReactNode).trim().startsWith(text));
  if (!match) throw new Error(text);
  return match;
}
function click(el: ReturnType<typeof button>) {
  expect(el.props.disabled).not.toBe(true);
  (el.props.onClick as () => void)();
}
function input(view: Mounted) {
  return findElements(view.tree, (el) => el.type === 'input')[0];
}
function type(view: Mounted, value: string) {
  (input(view).props.onChange as (e: unknown) => void)({ target: { value } });
}
function voices(view: Mounted) {
  return buttons(view).filter((el) => el.props['data-composer-voice-button']);
}

function fixture(options: { multiSelect?: boolean; choiceOnly?: boolean; pages?: boolean; installed?: boolean; denied?: boolean } = {}) {
  const grant = vi.fn(async () => ({ granted: !options.denied, expiresInMs: 1000 }));
  const revoke = vi.fn(async () => ({ revoked: true }));
  const result = Promise.withResolvers<{ text: string }>();
  const invoke = vi.fn(() => result.promise);
  browserFixture.activeEnv = new FakeBrowserEnv({
    grantMicrophone: grant, revokeMicrophone: revoke, invokePlugin: invoke,
  });
  const respond = vi.fn(async () => undefined);
  const install = vi.fn();
  const first = { question: 'Q1', options: [{ label: 'Alpha' }], multiSelect: options.multiSelect, choiceOnly: options.choiceOnly };
  const request: UserQuestionRequest = {
    id: 'request', sessionId: 'session', turnId: 'turn', callId: 'call', createdAt: '', expiresAt: '',
    questions: options.pages ? [first, { ...first, question: 'Q2' }] : [first],
  };
  const card = (id: string, enabled = true) => (
    <QuestionCard request={{ ...request, id }} voiceEnabled={enabled} onRespond={respond}
      checkVoiceInstalled={async () => options.installed ?? true} onRequestVoiceInstall={install} />
  );
  const view = mount(card(request.id));
  let now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  async function start() {
    click(voices(view)[0]);
    await view.settle();
    expect(voices(view)[0].props['aria-pressed']).toBe(true);
  }
  async function transcribe() {
    await start();
    now += 600;
    click(voices(view)[0]);
    await view.settle();
    expect(invoke).toHaveBeenCalledOnce();
    expect(revoke).toHaveBeenCalledOnce();
  }
  function tick(ms: number) { now += ms; }
  return { view, start, transcribe, tick, result, grant, revoke, respond, install, card };
}

it('语音关闭时普通问题只保留输入框', () => {
  const { view, card } = fixture();
  expect(voices(view)).toHaveLength(1);
  view.update(card('request', false));
  expect(voices(view)).toHaveLength(0);
  expect(input(view)).toBeDefined();
});

it('切题后新语音可以追加到新题，原题不变', async () => {
  const { view, transcribe, result } = fixture({ pages: true });
  type(view, '原题');
  click(button(view, '下一题'));
  type(view, '新题');
  await transcribe();
  result.resolve({ text: '补充' });
  await view.settle();
  expect(input(view).props.value).toBe('新题 补充');
  click(button(view, '上一题'));
  expect(input(view).props.value).toBe('原题');
});

it('纯选项题隐藏麦克风', () => {
  expect(voices(fixture({ choiceOnly: true }).view)).toHaveLength(0);
});

it.each([true, false])('紧凑转写保留手输，按多选状态处理预设，不自动提交 %s', async (multiSelect) => {
  const { view, transcribe, result, respond } = fixture({ multiSelect });
  expect(voices(view)[0].props.className).toContain('h-7 w-7');
  click(button(view, 'Alpha'));
  if (multiSelect) type(view, '草稿');
  await transcribe();
  result.resolve({ text: '语音\n内容' });
  await view.settle();
  expect(input(view).props.value).toBe(multiSelect ? '草稿 语音 内容' : '语音 内容');
  expect(button(view, 'Alpha').props['aria-pressed']).toBe(multiSelect);
  expect(respond).not.toHaveBeenCalled();
  click(button(view, '提交回答'));
  expect(respond).toHaveBeenCalledWith('request', { Q1: multiSelect ? 'Alpha、草稿 语音 内容' : '语音 内容' }, false);
});

it.each(['切题', '跳过', '提交回答', '卸载', '换请求'])('%s 立即撤销录音，原草稿与他题隔离', async (action) => {
  const { view, start, revoke, grant, card } = fixture({ pages: action === '切题' });
  type(view, '原稿');
  await start();
  expect(grant).toHaveBeenCalledOnce();
  expect(revoke).not.toHaveBeenCalled();
  if (action === '卸载') view.unmount();
  else if (action === '切题') click(button(view, '下一题'));
  else if (action === '换请求') view.update(card('replacement'));
  else click(button(view, action));
  expect(revoke).toHaveBeenCalledOnce();
  expect(cancel).toHaveBeenCalled();
  if (action === '切题') {
    expect(input(view).props.value).toBe('');
    await start();
    expect(grant).toHaveBeenCalledTimes(2);
    click(button(view, '上一题'));
  }
  if (action !== '卸载' && action !== '换请求') expect(input(view).props.value).toBe('原稿');
});

it.each(['切题', '跳过', '提交回答', '卸载', '换请求'])('%s 后迟到转写不落入任何草稿', async (action) => {
  const { view, transcribe, result, revoke, card } = fixture({ pages: action === '切题' });
  type(view, '原稿');
  await transcribe();
  if (action === '卸载') view.unmount();
  else if (action === '切题') click(button(view, '下一题'));
  else if (action === '换请求') view.update(card('replacement'));
  else click(button(view, action));
  if (action === '换请求') type(view, '新稿');
  result.resolve({ text: '迟到' });
  await view.settle();
  expect(revoke).toHaveBeenCalledOnce();
  if (action === '切题') {
    expect(input(view).props.value).toBe('');
    click(button(view, '上一题'));
  }
  expect(input(view).props.value).toBe(action === '换请求' ? '新稿' : '原稿');
});

it('转写失败保留草稿且不提交', async () => {
  const { view, transcribe, result, respond } = fixture();
  type(view, '保留');
  await transcribe();
  result.reject(new Error('offline'));
  await view.settle();
  expect(input(view).props.value).toBe('保留');
  expect(respond).not.toHaveBeenCalled();
  expect(voices(view)[0].props.title).toContain('offline');
});

it('信号取消后按钮自身丢弃迟到结果，恢复空闲', async () => {
  const result = Promise.withResolvers<{ text: string }>();
  const invokePlugin = vi.fn(() => result.promise);
  const segments = vi.fn();
  browserFixture.activeEnv = new FakeBrowserEnv({
    grantMicrophone: async () => ({ granted: true }), revokeMicrophone: async () => ({ revoked: true }),
    invokePlugin,
  });
  const voice = (signal: string) => (
    <ComposerVoiceButton cancelSignal={signal} onSegments={segments} onRequestInstall={vi.fn()} />
  );
  const view = mount(voice('one'));
  const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
  click(voices(view)[0]);
  await view.settle();
  clock.mockReturnValue(2000);
  click(voices(view)[0]);
  await view.settle();
  expect(invokePlugin).toHaveBeenCalledOnce();
  view.update(voice('two'));
  expect(voices(view)[0].props.disabled).toBe(false);
  result.resolve({ text: 'late' });
  await view.settle();
  expect(segments).not.toHaveBeenCalled();
});

it('独立窗保存后其他窗口能收到重读通知，关闭监听后不再触发', async () => {
  const refresh = vi.fn();
  const unsubscribe = watchWorkbenchPins(refresh);
  try {
    notifyWorkbenchPins();
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce());
  } finally {
    unsubscribe();
  }
  const other = vi.fn();
  const close = watchWorkbenchPins(other);
  try {
    notifyWorkbenchPins();
    await vi.waitFor(() => expect(other).toHaveBeenCalledOnce());
    expect(refresh).toHaveBeenCalledOnce();
  } finally {
    close();
  }
});

it('未装引擎只请求安装', async () => {
  const { view, install, grant } = fixture({ installed: false });
  click(voices(view)[0]);
  await view.settle();
  expect(install).toHaveBeenCalledOnce();
  expect(grant).not.toHaveBeenCalled();
});

it('拒绝授权保留手输', async () => {
  const { view, grant } = fixture({ denied: true });
  type(view, '保留');
  click(voices(view)[0]);
  await view.settle();
  expect(grant).toHaveBeenCalledOnce();
  expect(input(view).props.value).toBe('保留');
});

it('主聊与问答互斥，授权未返回时取消可立即交棒，迟到授权不撤销新录音', async () => {
  const pending = Promise.withResolvers<{ granted: boolean }>();
  const grant = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue({ granted: true });
  const revoke = vi.fn(async () => ({ revoked: true }));
  browserFixture.activeEnv = new FakeBrowserEnv({ grantMicrophone: grant, revokeMicrophone: revoke });
  const pair = (signal: number) => <>
    <ComposerVoiceButton size="sm" cancelSignal={signal} onSegments={vi.fn()} onRequestInstall={vi.fn()} />
    <ComposerVoiceButton onSegments={vi.fn()} onRequestInstall={vi.fn()} />
  </>;
  const view = mount(pair(0));
  click(voices(view)[0]);
  await view.settle();
  click(voices(view)[1]);
  await view.settle();
  expect(grant).toHaveBeenCalledOnce();
  view.update(pair(1));
  expect(revoke).toHaveBeenCalledOnce();
  click(voices(view)[1]);
  await view.settle();
  expect(grant).toHaveBeenCalledTimes(2);
  pending.resolve({ granted: true });
  await view.settle();
  expect(revoke).toHaveBeenCalledOnce();
  expect(voices(view)[1].props['aria-pressed']).toBe(true);
});

it('首页默认四卡，更多直开内置和插件，支持清空与恢复', () => {
  browserFixture.activeEnv = new FakeBrowserEnv({});
  const update = vi.fn();
  const open = vi.fn();
  const plugin = vi.fn();
  const slot = { plugin: { manifest: { id: 'demo', name: 'Demo' } }, declaration: { id: 'tab', title: 'Extension' } } as PluginSlotItem;
  function Home() {
    const [pins, setPins] = useState<WorkbenchStarterTabKind[]>([...DEFAULT_WORKBENCH_PINNED_CARDS, 'changes']);
    return <WorkbenchHomeCards pinnedCards={pins} onOpenKind={open} pluginSlots={[slot]} onOpenPluginTab={plugin}
      onUpdatePinnedCards={(next) => { update(next); setPins(next); }} />;
  }
  const view = mount(<Home />);
  const pins = () => buttons(view).filter((el) => el.props['aria-pressed'] === true);
  expect(pins()).toHaveLength(4);
  expect(buttons(view)).toHaveLength(10);
  click(button(view, '更多'));
  for (const kind of WORKBENCH_STARTER_TAB_KINDS) {
    click(button(view, workbenchTabDisplayTitle(kind)));
    expect(open).toHaveBeenLastCalledWith(kind);
  }
  click(button(view, 'Extension'));
  expect(plugin).toHaveBeenCalledWith(slot);
  click(buttons(view).find((el) => el.props['aria-pressed'] === false)!);
  expect(update).toHaveBeenLastCalledWith([...DEFAULT_WORKBENCH_PINNED_CARDS, 'review']);
  for (let i = 0; i < 5; i++) click(pins()[0]);
  expect(update).toHaveBeenLastCalledWith([]);
  expect(extractNodeText(view.tree)).toContain('尚未固定快捷入口');
  for (const kind of WORKBENCH_STARTER_TAB_KINDS) expect(button(view, workbenchTabDisplayTitle(kind))).toBeDefined();
  click(button(view, '恢复默认'));
  expect(update).toHaveBeenLastCalledWith(DEFAULT_WORKBENCH_PINNED_CARDS);
  expect(pins()).toHaveLength(4);
});

it('两处菜单复用首页，零固定只读模式仍能展开直开', () => {
  for (const source of [right, content]) {
    expect(source).toMatch(/<WorkbenchHomeCards[\s>]/);
    expect(source).not.toMatch(/STARTER_TAB_KINDS\s*\.\s*map/);
  }
  browserFixture.activeEnv = new FakeBrowserEnv({});
  const open = vi.fn();
  const view = mount(<WorkbenchHomeCards pinnedCards={[]} onOpenKind={open} />);
  expect(buttons(view)).toHaveLength(1);
  click(button(view, '更多'));
  expect(buttons(view)).toHaveLength(9);
  click(button(view, workbenchTabDisplayTitle('team')));
  expect(open).toHaveBeenCalledWith('team');
});

it('渲染桥保留空数组且仅在变化时带上固定卡补丁', async () => {
  const updateSettings = vi.fn(async (patch) => ({ ...sanitizeSettings({}), ...patch }));
  browserFixture.activeEnv = new FakeBrowserEnv({ updateSettings });
  const previous = sanitizeSettings({});
  expect(previous.workbenchPinnedCards).toEqual(DEFAULT_WORKBENCH_PINNED_CARDS);
  const saved = await persistSettingsOrThrow({ ...previous, workbenchPinnedCards: [] }, previous);
  expect(updateSettings.mock.calls[0][0].workbenchPinnedCards).toEqual([]);
  expect(saved.workbenchPinnedCards).toEqual([]);
  await persistSettingsOrThrow(saved, saved);
  expect(updateSettings.mock.calls[1][0]).not.toHaveProperty('workbenchPinnedCards');
});

it('重渲染、打字与父级同 id 刷新不误取消录音，手输与转写正常拼接', async () => {
  const { view, start, tick, result, revoke, card } = fixture();
  type(view, '开头');
  await start();
  view.update(card('request'));
  type(view, '开头补充');
  view.update(card('request'));
  await view.settle();
  expect(revoke).not.toHaveBeenCalled();
  expect(cancel).not.toHaveBeenCalled();
  expect(voices(view)[0].props['aria-pressed']).toBe(true);
  expect(voices(view)[0].props.disabled).toBe(false);
  tick(600);
  click(voices(view)[0]);
  await view.settle();
  expect(revoke).toHaveBeenCalledOnce();
  result.resolve({ text: '语音' });
  await view.settle();
  expect(input(view).props.value).toBe('开头补充 语音');
  expect(input(view).props.value).not.toContain('\n');
});

it('多段与含换行转写统一压成单行空格写入 input，不产生换行符', async () => {
  const { view, transcribe, result } = fixture();
  type(view, '手输');
  await transcribe();
  result.resolve(Object.assign({ text: '' }, {
    segments: [{ start: 0, text: '第一段' }, { start: 1, text: '第二段\n第三段' }],
  }));
  await view.settle();
  expect(input(view).props.value).toBe('手输 第一段 第二段 第三段');
  expect(input(view).props.value).not.toMatch(/[\r\n]/);
});

it('录音中与转写中按 Esc 立即释放麦克风，转写迟到结果丢弃且不重复 revoke', async () => {
  const { view, start, tick, result, revoke, grant } = fixture();
  await start();
  const env = browserFixture.activeEnv!;
  const pressEsc = () => {
    for (const fn of [...(env.docListeners.get('keydown') ?? [])]) {
      fn({ key: 'Escape', preventDefault: () => undefined, stopPropagation: () => undefined } as unknown as Event);
    }
  };
  pressEsc();
  await view.settle();
  expect(revoke).toHaveBeenCalledOnce();
  expect(voices(view)[0].props['aria-pressed']).toBeUndefined();
  expect(voices(view)[0].props.disabled).toBe(false);

  // 锁已释放可立即开始第二段录音
  await start();
  expect(grant).toHaveBeenCalledTimes(2);
  tick(600);
  click(voices(view)[0]);
  await view.settle();
  expect(voices(view)[0].props.title).toBe(t('workbench.voiceTranscribing'));
  expect(revoke).toHaveBeenCalledTimes(2);
  pressEsc();
  result.resolve({ text: '迟到' });
  await view.settle();
  expect(revoke).toHaveBeenCalledTimes(2);
  expect(input(view).props.value).toBe('');
  expect(voices(view)[0].props['aria-pressed']).toBeUndefined();
  expect(voices(view)[0].props.disabled).toBe(false);
});

it('默认未装引擎打开安装向导可下载可关闭不残留遮罩，切题与跳过后也不留弹窗', async () => {
  const invokePlugin = vi.fn(async ({ method }: { method: string }) => {
    if (method === 'status') return { installed: false, engineId: null };
    if (method === 'install') return { started: true, message: '' };
    if (method === 'installStatus') return { active: false, done: true, phase: '完成', pct: 100, bytes: 10, total: 10, error: null };
    throw new Error(`unexpected ${method}`);
  });
  const grantMicrophone = vi.fn(async () => ({ granted: true, expiresInMs: 1000 }));
  browserFixture.activeEnv = new FakeBrowserEnv({
    grantMicrophone,
    revokeMicrophone: async () => ({ revoked: true }),
    invokePlugin,
  });
  const respond = vi.fn(async () => undefined);
  const request: UserQuestionRequest = {
    id: 'install-req', sessionId: 'session', turnId: 'turn', callId: 'call', createdAt: '', expiresAt: '',
    questions: [
      { question: 'Q1', options: [{ label: 'Alpha' }] },
      { question: 'Q2', options: [{ label: 'Beta' }] },
    ],
  };
  const view = mount(<QuestionCard request={request} voiceEnabled onRespond={respond} checkVoiceInstalled={async () => false} />);
  const overlays = () => findElements(view.tree, (el) => el.props?.['data-radix-overlay'] === true || el.props?.['data-radix-overlay'] === 'true');
  expect(overlays()).toHaveLength(0);
  click(voices(view)[0]);
  await view.settle();
  expect(overlays()).toHaveLength(1);
  expect(invokePlugin).toHaveBeenCalledWith(expect.objectContaining({ pluginId: 'voice-input', method: 'status' }));
  expect(grantMicrophone).not.toHaveBeenCalled();

  click(button(view, t('workbench.voiceDownload')));
  await view.settle();
  expect(invokePlugin).toHaveBeenCalledWith(expect.objectContaining({ method: 'install' }));

  // 弹窗打开期间卡片快捷键让位，不误翻页或提交
  const cardEl = findElements(view.tree, (el) => typeof el.props.onKeyDown === 'function')[0];
  (cardEl.props.onKeyDown as (e: unknown) => void)({ key: 'Enter', target: { tagName: 'DIV' }, preventDefault() {}, nativeEvent: {} });
  expect(respond).not.toHaveBeenCalled();

  const closeBtn = buttons(view).find((el) => el.props['aria-label'] === t('workbench.uiCloseDialog'))!;
  click(closeBtn);
  await view.settle();
  expect(overlays()).toHaveLength(0);

  click(voices(view)[0]);
  await view.settle();
  expect(overlays()).toHaveLength(1);
  click(button(view, '下一题'));
  await view.settle();
  expect(overlays()).toHaveLength(0);
  expect(extractNodeText(view.tree)).toContain('Q2');
  expect(extractNodeText(view.tree)).not.toContain('Q1');
  expect(respond).not.toHaveBeenCalled();
  expect(grantMicrophone).not.toHaveBeenCalled();
});

it('主窗/独立窗/侧边栏三处接线与全局同步链路源码契约', () => {
  expect(appSource).toContain('voiceEnabled={!(workbenchOpen && workbenchFullscreen) && questionVoiceEnabled(plugins)}');
  expect(appSource).toContain('<QuestionCard voiceEnabled={questionVoiceEnabled(plugins)} request={req} onRespond={handleRespondQuestion} />');
  expect(sideSource).toContain('voiceEnabled={questionVoiceEnabled(extensions.plugins)}');
  expect(appSource).toContain('watchWorkbenchPins(');
  expect(appSource).toContain('onUpdatePinnedCards={updatePinnedCards}');
  expect(appSource).toContain('updateWorkbenchPinnedCards(next)');
  expect(appSource).not.toContain('updateSettingsLatest');
  expect(detachedSource).toContain('watchWorkbenchPins(refreshTheme)');
  expect(detachedSource).toContain('updateWorkbenchPinnedCards(next)');
  expect(right).toContain('<WorkbenchHomeCards');
  expect(content).toContain('<WorkbenchHomeCards');
});

it('固定按钮键盘 focus 与触摸可见，窄窗单列宽窗双列类名齐备', () => {
  browserFixture.activeEnv = new FakeBrowserEnv({});
  const view = mount(<WorkbenchHomeCards pinnedCards={[...DEFAULT_WORKBENCH_PINNED_CARDS]} onOpenKind={vi.fn()} onUpdatePinnedCards={vi.fn()} />);
  const pinButtons = buttons(view).filter((el) => el.props['aria-pressed'] === true);
  for (const el of pinButtons) {
    expect(el.props.className).toContain('focus:opacity-100');
    expect(el.props.className).toContain('group-hover:opacity-100');
    expect(el.props.className).toContain('[@media(hover:hover)]:opacity-0');
  }
  const grids = findElements(view.tree, (el) => String(el.props.className).includes('grid-cols-1'));
  expect(grids.some((el) => String(el.props.className).includes('@[420px]:grid-cols-2'))).toBe(true);
});

it('固定卡补丁串行写宿主且写成功后才广播，前笔失败不阻断后笔', async () => {
  const first = Promise.withResolvers<ReturnType<typeof sanitizeSettings>>();
  const updateSettings = vi.fn()
    .mockImplementationOnce(() => first.promise)
    .mockImplementation(async (patch) => ({ ...sanitizeSettings({}), ...patch }));
  browserFixture.activeEnv = new FakeBrowserEnv({ updateSettings });
  const refresh = vi.fn();
  const stop = watchWorkbenchPins(refresh);
  try {
    const p1 = updateWorkbenchPinnedCards(['team', 'team']);
    const p2 = updateWorkbenchPinnedCards([]);
    await Promise.resolve();
    await Promise.resolve();
    expect(updateSettings).toHaveBeenCalledTimes(1);
    expect(updateSettings.mock.calls[0][0]).toEqual({ workbenchPinnedCards: ['team'] });
    expect(refresh).not.toHaveBeenCalled();
    first.resolve({ ...sanitizeSettings({}), workbenchPinnedCards: ['team'] });
    expect(await p1).toEqual(['team']);
    expect(await p2).toEqual([]);
    expect(updateSettings).toHaveBeenCalledTimes(2);
    expect(updateSettings.mock.calls[1][0]).toEqual({ workbenchPinnedCards: [] });
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(2));

    updateSettings.mockRejectedValueOnce(new Error('disk full'))
      .mockImplementationOnce(async (patch) => ({ ...sanitizeSettings({}), ...patch }));
    const bad = updateWorkbenchPinnedCards(['review']);
    const good = updateWorkbenchPinnedCards([]);
    await expect(bad).rejects.toThrow('disk full');
    expect(await good).toEqual([]);
    expect(updateSettings).toHaveBeenLastCalledWith({ workbenchPinnedCards: [] });
  } finally {
    stop();
  }
});

it('persistSettingsOrThrow 仅在实际提交固定卡补丁且落盘后广播，空数组不回退', async () => {
  const updateSettings = vi.fn(async (patch) => ({ ...sanitizeSettings({}), ...patch }));
  browserFixture.activeEnv = new FakeBrowserEnv({ updateSettings });
  const refresh = vi.fn();
  const stop = watchWorkbenchPins(refresh);
  try {
    const base = sanitizeSettings({});
    const cleared = await persistSettingsOrThrow({ ...base, workbenchPinnedCards: [] }, base);
    expect(cleared.workbenchPinnedCards).toEqual([]);
    expect(updateSettings.mock.calls[0][0]).toHaveProperty('workbenchPinnedCards', []);
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce());

    refresh.mockClear();
    await persistSettingsOrThrow({ ...cleared, fontSize: 16 }, cleared);
    expect(updateSettings.mock.calls[1][0]).not.toHaveProperty('workbenchPinnedCards');
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(refresh).not.toHaveBeenCalled();
  } finally {
    stop();
  }
});

it('BroadcastChannel 不可用时降级 storage 事件，只响应固定卡失效键且可退订', () => {
  const realBC = globalThis.BroadcastChannel;
  class ThrowingBC {
    constructor() { throw new Error('SecurityError'); }
  }
  vi.stubGlobal('BroadcastChannel', ThrowingBC);
  const env = new FakeBrowserEnv({});
  browserFixture.activeEnv = env;
  const setItem = vi.fn();
  (envWindow() as unknown as Record<string, unknown>).localStorage = { setItem };
  try {
    const refresh = vi.fn();
    const stop = watchWorkbenchPins(refresh);
    expect(env.winListeners.get('storage')?.size).toBe(1);
    notifyWorkbenchPins();
    notifyWorkbenchPins();
    expect(setItem).toHaveBeenCalledTimes(2);
    const k1 = setItem.mock.calls[0][0] as string;
    const v1 = setItem.mock.calls[0][1] as string;
    expect(setItem.mock.calls[1][0]).toBe(k1);
    expect(setItem.mock.calls[1][1]).not.toBe(v1);
    envWindow().dispatchEvent({ type: 'storage', key: k1 } as unknown as Event);
    expect(refresh).toHaveBeenCalledOnce();
    envWindow().dispatchEvent({ type: 'storage', key: 'other' } as unknown as Event);
    expect(refresh).toHaveBeenCalledOnce();
    stop();
    envWindow().dispatchEvent({ type: 'storage', key: k1 } as unknown as Event);
    expect(refresh).toHaveBeenCalledOnce();
  } finally {
    vi.stubGlobal('BroadcastChannel', realBC);
    vi.unstubAllGlobals();
  }
});

function envWindow(): Window {
  return (globalThis as unknown as { window: Window }).window;
}
