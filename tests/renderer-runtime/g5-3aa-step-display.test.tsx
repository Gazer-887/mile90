import React from 'react';
import { renderToString } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import type { Message, Turn } from '@shared/contracts';
import { DEFAULT_HOST_APP_SETTINGS, type AppSettings, type AppSettingsPatch, type StepDisplayLevel } from '@shared/desktop';
import { persistSettingsOrThrow, sanitizeSettings } from '../../src/renderer/src/services/host-bridge';
import { browserFixture, FakeBrowserEnv, extractNodeText, findElements, mountReactTree } from './plan18-stage2-ui-harness';
import { GeneralSettingsPane } from '../../src/renderer/src/components/settings/sections/GeneralSettingsPane';
import { TimelineList, TurnProcessSummary, formatToolRowSummary } from '../../src/renderer/src/components/chat/TimelineList';
import {
  classifyTurnReplies, groupAdjacentToolMessages, isTrivialProgressChatter, shouldAutoCollapseTurn,
} from '../../src/renderer/src/components/chat/step-display';
import app from '../../src/renderer/src/App.tsx?raw';
import side from '../../src/renderer/src/components/chat/SideConversationPanel.tsx?raw';
import detached from '../../src/renderer/src/components/chat/DetachedConversationWindow.tsx?raw';
import detachedWorkbench from '../../src/renderer/src/components/workbench/DetachedWorkbenchWindow.tsx?raw';

vi.mock('../../src/renderer/src/components/ui/SelectMenu', () => ({
  SelectMenu: ({ ariaLabel, onValueChange }: { ariaLabel: string; onValueChange: (v: string) => void }) =>
    <select aria-label={ariaLabel} onChange={e => onValueChange(e.target.value)} />,
}));

const now = '2026-12-26T00:00:00Z';
const turn: Turn = {
  id: 't', sessionId: 's', seq: 1, status: 'running', modelId: null, providerId: null,
  startedAt: now, endedAt: null, error: null,
};
function message(id: string, content: string, changes: Partial<Message> = {}): Message {
  return {
    id, content, role: 'tool', toolName: 'run_command', seq: 1, turnId: 't', sessionId: 's',
    status: 'completed', toolCallId: id, reasoning: null, reasoningVisible: false,
    createdAt: now, updatedAt: now, ...changes,
  };
}
const common = { fileChanges: [], approvalAudits: [], onOpenFileDiff: vi.fn() };
const tool = message('a', '[2026-12-26] OK');
function summary(level: StepDisplayLevel, tools = [tool], status: Turn['status'] = 'running') {
  return <TurnProcessSummary {...common} turn={{ ...turn, status }} toolMessages={tools} stepDisplayLevel={level} />;
}

it('相邻同类才合组，读取、编辑、再次读取按发生顺序排列', () => {
  const tools = ['read_file', 'edit_file', 'read_file', 'read_file'].map((toolName, i) =>
    message(String(i), 'A', { toolName }));
  const groups = groupAdjacentToolMessages(tools, name => name === 'read_file' ? 'explore' : 'change');
  expect(groups.map(g => g.key)).toEqual(['explore:0', 'change:1', 'explore:2']);
  expect(groups.map(g => g.items.length)).toEqual([1, 1, 2]);
  const html = renderToString(summary('detailed', tools));
  expect([...html.matchAll(/data-tool-message-id="(\d)"/g)].map(m => m[1])).toEqual(['0', '1', '2', '3']);
});

it('四档分别显示胶囊、最近三步、组内行、完整详情预览', () => {
  const tools = [1, 2, 3, 4].map(i => message(String(i), 'log-' + i));
  const [short, normal, detail, full] = (['concise', 'standard', 'detailed', 'expanded'] as const)
    .map(level => renderToString(summary(level, tools)));
  expect(short).not.toContain('log-4');
  expect(normal).toContain('log-4');
  expect(normal).not.toContain('log-1');
  expect(normal).not.toContain('data-tool-message-id');
  expect(detail).toContain('data-tool-message-id="1"');
  expect(detail).not.toContain('data-find-body');
  expect(full).toContain('data-step-auto-collapse="manual"');
  expect(full).toContain('data-find-body');
  expect(full).toContain('max-h-64');
});

it('失败和沙箱拦截在简洁档可见，运行中不显示退出码', () => {
  const blocked = message('b', '{"output":{"sandboxBlocked":true}}', { status: 'failed' });
  const html = renderToString(summary('concise', [blocked], 'completed'));
  expect(html).toContain('失败');
  expect(html).toContain('沙箱');
  const live = renderToString(summary('expanded', [message('r', '{"output":{"exitCode":9876}}', { status: 'running' })]));
  expect(live).toContain('执行中');
  expect(live).not.toContain('9876');
});

it('旧日志、对象、数组和嵌套 JSON 均可读，长预览有界，凭证不可复制', () => {
  const render = (content: string, toolName = 'run_command') =>
    renderToString(summary('expanded', [message('a', content, { toolName })]));
  expect(render(tool.content)).toContain('[2026-12-26] OK');
  expect(formatToolRowSummary('run_command', tool.content)).toBe('[2026-12-26] OK');
  expect(formatToolRowSummary('run_command', '[INFO] 校验通过')).toBe('[INFO] 校验通过');
  expect(formatToolRowSummary('run_command', '{"broken":')).toBe('没有可显示的工具详情');
  expect(formatToolRowSummary('run_command', '["a",')).toBe('没有可显示的工具详情');
  expect(render('{"ok":true,"count":3}')).toContain('&quot;count&quot;: 3');
  expect(render('["a","b"]')).toContain('&quot;b&quot;');
  expect(render(JSON.stringify({ output: '{"count":3}' }))).toContain('&quot;count&quot;: 3');
  const long = render(JSON.stringify({ payload: 'x'.repeat(3000) }));
  expect(long).toContain('xxx...');
  expect(long).not.toContain('x'.repeat(2001));
  expect(render('vault_ref_example')).toContain('[REDACTED]');
  for (const name of ['vault_list', 'vault_request_credential', 'browser_fill_secret']) {
    const html = render('vault_ref_example' + 'x'.repeat(3000), name);
    expect(html).not.toContain('vault_ref_');
    expect(html).not.toContain('复制');
  }
});

it('同一轮从运行到完成保留手动打开的摘要、组和工具行', () => {
  browserFixture.activeEnv = new FakeBrowserEnv({});
  const timeline = (status: Turn['status']) => <TimelineList {...common} sessionId="s"
    turns={[{ ...turn, status }]} messages={[tool]} />;
  const mounted = mountReactTree(timeline('running'));
  try {
    const buttons = () => findElements(mounted.tree, el => el.type === 'button' && typeof el.props['aria-expanded'] === 'boolean');
    for (let i = 0; i < 3; i++) {
      const closed = buttons().find(el => !el.props['aria-expanded']);
      expect(closed).toBeDefined();
      (closed!.props.onClick as () => void)();
    }
    expect(buttons().filter(el => el.props['aria-expanded'])).toHaveLength(3);
    mounted.update(timeline('completed'));
    expect(buttons().filter(el => el.props['aria-expanded'])).toHaveLength(3);
    expect(findElements(mounted.tree, el => el.props['data-find-body'] === '')).toHaveLength(1);
  } finally { mounted.unmount(); }
});

it('详细档仅在正常完成且无干预时收起', () => {
  const mounted = mountReactTree(summary('detailed'));
  const open = () => findElements(mounted.tree, el => el.props['aria-expanded'] === true).length;
  expect(open()).toBeGreaterThan(0);
  mounted.update(summary('detailed', [tool], 'completed'));
  expect(open()).toBe(0);
  mounted.unmount();
  const base = {
    stepDisplayLevel: 'detailed', stepAutoCollapse: 'on-complete', turnStatus: 'completed',
    userSelectingText: false, userManuallyToggled: false, userScrolledUp: false,
  } as const;
  expect(shouldAutoCollapseTurn(base)).toBe(true);
  for (const key of ['userSelectingText', 'userManuallyToggled', 'userScrolledUp', 'hasRunningSubagents',
    'hasFailedOrDenied', 'hasSandboxBlocked']) expect(shouldAutoCollapseTurn({ ...base, [key]: true })).toBe(false);
  expect(shouldAutoCollapseTurn({ ...base, stepAutoCollapse: 'manual' })).toBe(false);
  expect(shouldAutoCollapseTurn({ ...base, turnStatus: 'failed' })).toBe(false);
});

it('保留结论、交互、定位、失败后的最后进度，只折叠明确的预告', () => {
  const messages = ['正在检查', '发现 3 个错误', '交互', '目标', '最终结果', ''].map((content, i) =>
    message(String(i), content, { role: 'assistant' }));
  const input = {
    assistantMessages: messages, turnStatus: 'completed', findTargetMessageId: '3',
    hasInteractiveContent: (m: Message) => m.id === '2',
  } as const;
  const all = classifyTurnReplies({ ...input, retention: 'conclusions' });
  expect(all.finalReply?.id).toBe('4');
  expect(all.asideMessages.map(m => m.id)).toEqual(['0']);
  expect(all.visibleReplies.map(m => m.id)).toEqual(['1', '2', '3', '4']);
  expect(classifyTurnReplies({ ...input, retention: 'final-only' }).visibleReplies.map(m => m.id)).toEqual(['2', '3', '4']);
  expect(classifyTurnReplies({ ...input, retention: 'final-only', turnStatus: 'failed',
    assistantMessages: messages.slice(0, 1) }).visibleReplies).toEqual([messages[0]]);
  for (const text of ['先查一下 a.ts', 'Checking... 3', '错误', '1. 结论', '风险', 'https://example.org']) {
    expect(isTrivialProgressChatter(text)).toBe(false);
  }
});

it('常规设置通过最新状态更新三项偏好，完全展开时带出手动收起', () => {
  let settings: AppSettings = { ...DEFAULT_HOST_APP_SETTINGS };
  const update = vi.fn(async (fn: (current: AppSettings) => AppSettings) => { settings = sanitizeSettings(fn(settings)); return true; });
  const mounted = mountReactTree(<GeneralSettingsPane visible open={false} settings={settings}
    appInfo={null} updateSettingsLatest={update} />);
  function choose(label: string, value: string) {
    const menu = findElements(mounted.tree, el => el.type === 'select' && el.props['aria-label'] === label)[0];
    (menu!.props.onChange as (e: unknown) => void)({ target: { value } });
  }
  choose('工作步骤展示', 'expanded');
  expect(settings).toMatchObject({ stepDisplayLevel: 'expanded', stepAutoCollapse: 'manual' });
  choose('工作步骤收起时机', 'on-complete');
  choose('收起后显示的回复', 'final-only');
  expect(settings).toMatchObject({ stepAutoCollapse: 'on-complete', collapsedReplyRetention: 'final-only' });
  expect(update).toHaveBeenCalledTimes(3);
  mounted.unmount();
});

it('主聊、两个侧栏入口、独立窗与侧栏时间线均传入三项偏好', () => {
  for (const field of ['stepDisplayLevel', 'stepAutoCollapse', 'collapsedReplyRetention']) {
    expect(app.split(field + '={settings.' + field + '}')).toHaveLength(4);
    expect(detached).toContain(field + '={settings.' + field + '}');
    expect(detachedWorkbench).toContain(field + '={settings?.' + field + '}');
    expect(side).toContain(field + '={' + field + '}');
  }
});

function turnExpanded(mounted: ReturnType<typeof mountReactTree>): boolean {
  const root = findElements(mounted.tree, el => typeof el.props['data-step-level'] === 'string')[0];
  expect(root).toBeDefined();
  const header = findElements(root!, el => el.type === 'button' && typeof el.props['aria-expanded'] === 'boolean')[0];
  expect(header).toBeDefined();
  return header!.props['aria-expanded'] === true;
}

function mountDetailedRunning(extra: Partial<React.ComponentProps<typeof TurnProcessSummary>> = {}, tools: Message[] = [tool]) {
  const props = { ...common, toolMessages: tools, stepDisplayLevel: 'detailed' as const, ...extra };
  const mounted = mountReactTree(<TurnProcessSummary {...props} turn={{ ...turn, status: 'running' }} />);
  return {
    mounted,
    finish: () => {
      mounted.update(<TurnProcessSummary {...props} turn={{ ...turn, status: 'completed' }} />);
      return turnExpanded(mounted);
    },
  };
}

it('memo 比较函数覆盖全部步骤相关 props，同 props 不重绘', () => {
  const memo = TurnProcessSummary as unknown as {
    compare: (a: Record<string, unknown>, b: Record<string, unknown>) => boolean;
  };
  expect(typeof memo.compare).toBe('function');
  const base: Record<string, unknown> = {
    ...common, turn, toolMessages: [tool], stepDisplayLevel: 'detailed', stepAutoCollapse: 'on-complete',
    wasAtBottomRef: { current: true }, hasRunningSubagents: false, hasFailedSubagents: false,
  };
  expect(memo.compare(base, { ...base })).toBe(true);
  for (const change of [
    { stepDisplayLevel: 'concise' }, { stepAutoCollapse: 'manual' },
    { wasAtBottomRef: { current: false } }, { hasRunningSubagents: true }, { hasFailedSubagents: true },
  ]) expect(memo.compare(base, { ...base, ...change })).toBe(false);
});

it('完成自动收起在真实组件接线中尊重上翻、运行子智能体、失败/沙箱/manual 与无选字守卫', () => {
  browserFixture.activeEnv = new FakeBrowserEnv({});
  const baseControl = mountDetailedRunning({ wasAtBottomRef: { current: true } });
  expect(baseControl.finish()).toBe(false);
  baseControl.mounted.unmount();

  for (const extra of [
    { wasAtBottomRef: { current: false } },
    { hasRunningSubagents: true },
    { hasFailedSubagents: true },
    { stepAutoCollapse: 'manual' as const },
  ]) {
    const run = mountDetailedRunning(extra);
    expect(run.finish()).toBe(true);
    run.mounted.unmount();
  }

  const failedTool = mountDetailedRunning({}, [message('f', '{"output":{"ok":false}}', { status: 'failed' })]);
  expect(failedTool.finish()).toBe(true);
  expect(extractNodeText(failedTool.mounted.tree)).toContain('失败');
  failedTool.mounted.unmount();

  const sandbox = mountDetailedRunning({}, [message('s', '{"output":{"sandboxBlocked":true}}')]);
  expect(sandbox.finish()).toBe(true);
  expect(extractNodeText(sandbox.mounted.tree)).toContain('工作区沙箱拦截');
  sandbox.mounted.unmount();

  const liveTool = mountDetailedRunning({}, [message('r', '{"output":{"summary":"后台校验中"}}', { status: 'running' })]);
  expect(liveTool.finish()).toBe(true);
  expect(extractNodeText(liveTool.mounted.tree)).toContain('执行中');
  liveTool.mounted.unmount();

  // 非 SSR 下 window.getSelection 缺失也不得抛错或误拦收起
  const noSelectionApi = mountDetailedRunning();
  (window as unknown as { getSelection?: unknown }).getSelection = undefined;
  expect(noSelectionApi.finish()).toBe(false);
  noSelectionApi.mounted.unmount();
});

it('选字保护只认锚点落在本轮 section 内的非空选区', () => {
  browserFixture.activeEnv = new FakeBrowserEnv({});
  const insideNode = { name: 'inside-anchor' };
  const outsideNode = { name: 'outside-anchor' };
  const turnSection = { contains: (node: unknown) => node === insideNode };
  const w = window as unknown as { getSelection?: unknown };
  const origGetSelection = w.getSelection;
  try {
    const runWithSelection = (anchorNode: object, selectedText: string) => {
      const run = mountDetailedRunning();
      const rootEl = findElements(run.mounted.tree, el => typeof el.props['data-step-level'] === 'string')[0]!;
      const hostEl = (rootEl.props.ref as { current: Record<string, unknown> }).current;
      hostEl.closest = (selector: string) => selector === 'section' ? turnSection : null;
      w.getSelection = () => ({ toString: () => selectedText, anchorNode });
      const stayedOpen = run.finish();
      run.mounted.unmount();
      return stayedOpen;
    };
    expect(runWithSelection(insideNode, '本轮选中的字')).toBe(true);
    expect(runWithSelection(outsideNode, '本轮选中的字')).toBe(false);
    expect(runWithSelection(insideNode, '')).toBe(false);
  } finally {
    w.getSelection = origGetSelection;
  }
});

it('自动收起后手动再展开不被后续完成态重渲染收走', () => {
  browserFixture.activeEnv = new FakeBrowserEnv({});
  const run = mountDetailedRunning();
  expect(run.finish()).toBe(false);
  const root = findElements(run.mounted.tree, el => typeof el.props['data-step-level'] === 'string')[0]!;
  const header = findElements(root, el => el.type === 'button' && el.props['aria-expanded'] === false)[0]!;
  (header.props.onClick as () => void)();
  expect(turnExpanded(run.mounted)).toBe(true);
  run.mounted.flush();
  expect(turnExpanded(run.mounted)).toBe(true);
  run.mounted.unmount();
});

it('Ctrl+F 命中相邻第二组读取时只展开目标组与目标行并给出源码定位', () => {
  browserFixture.activeEnv = new FakeBrowserEnv({});
  const tools = [
    message('r1', '{"input":{"path":"first.txt"},"output":{"stdout":"FIRST_ONLY"}}', { toolName: 'read_file', seq: 1 }),
    message('e1', '{"input":{"path":"A.md"}}', { toolName: 'edit_file', seq: 2 }),
    message('r2', '{"input":{"path":"A.md"},"output":{"stdout":"SECOND_READ_NEEDLE"}}', { toolName: 'read_file', seq: 3 }),
  ];
  const mounted = mountReactTree(<TurnProcessSummary {...common} turn={{ ...turn, status: 'completed' }}
    toolMessages={tools} stepDisplayLevel="concise" findRevealTool={{ messageId: 'r2', seq: 99 }} />);
  try {
    expect(turnExpanded(mounted)).toBe(true);
    expect(findElements(mounted.tree, el => el.props['data-tool-message-id'] === 'r1')).toHaveLength(0);
    const r2 = findElements(mounted.tree, el => el.props['data-tool-message-id'] === 'r2');
    expect(r2).toHaveLength(1);
    const rowButton = findElements(r2[0]!, el => el.type === 'button')[0]!;
    expect(rowButton.props['aria-expanded']).toBe(true);
    const body = findElements(r2[0]!, el => el.props['data-find-body'] === '');
    expect(body).toHaveLength(1);
    expect(String(body[0]!.props.className)).not.toContain('fold-tool-payload');
    expect(extractNodeText(body[0]!)).toContain('SECOND_READ_NEEDLE');
  } finally { mounted.unmount(); }
});

it('凭证工具对非 vault_ref_ 敏感载荷、嵌套 JSON 字符串 output 与转义引用均不泄露且不可复制', () => {
  const positiveCopy = renderToString(summary('expanded', [message('long', 'x'.repeat(3000))], 'completed'));
  expect(positiveCopy).toContain('复制全文');

  for (const name of ['vault_list', 'vault_request_credential', 'browser_fill_secret']) {
    const rich = renderToString(summary('expanded', [message('a', JSON.stringify({
      input: { origin: 'https://accounts.example.com', username: 'nonref-user-111' },
      output: { status: 'filled', summary: '安全摘要可见', password: 'nonref-pass-222', token: 'nonref-token-333', nested: { secret: 'nonref-nested-444' } },
    }), { toolName: name })], 'completed'));
    expect(rich).toContain('安全摘要可见');
    for (const leak of ['nonref-user-111', 'nonref-pass-222', 'nonref-token-333', 'nonref-nested-444', 'vault_ref_']) {
      expect(rich).not.toContain(leak);
    }
    expect(rich).not.toContain('复制全文');

    const stringifiedOutput = renderToString(summary('expanded', [message('b', JSON.stringify({
      output: JSON.stringify({ summary: '嵌套JSON摘要可见', token: 'nested-secret-555' }),
    }), { toolName: name })], 'completed'));
    expect(stringifiedOutput).toContain('嵌套JSON摘要可见');
    expect(stringifiedOutput).not.toContain('nested-secret-555');
    expect(stringifiedOutput).not.toContain('复制全文');

    const plainText = renderToString(summary('expanded', [message('c', 'raw-plain-secret-666', { toolName: name })], 'completed'));
    expect(plainText).not.toContain('raw-plain-secret-666');
    expect(plainText).not.toContain('复制全文');

    const escapedRefRaw = JSON.stringify({ output: { summary: 'vault_ref_escaped' } }).replace('vault_ref_', 'vault\\u005fref_');
    expect(escapedRefRaw.includes('vault_ref_')).toBe(false);
    const escapedHtml = renderToString(summary('expanded', [message('d', escapedRefRaw, { toolName: name })], 'completed'));
    expect(escapedHtml).not.toContain('vault_ref_');
    expect(escapedHtml).not.toContain('escaped');
  }

  const nonCredEscaped = renderToString(summary('expanded', [message('e',
    JSON.stringify({ output: { summary: 'vault_ref_escaped' } }).replace('vault_ref_', 'vault\\u005fref_'))], 'completed'));
  expect(nonCredEscaped).toContain('[REDACTED]');
  expect(nonCredEscaped).not.toContain('vault_ref_escaped');
});

it('对象 output、退出码与结构化字段按精确 dd 值呈现，运行中隐藏退出码', () => {
  browserFixture.activeEnv = new FakeBrowserEnv({});
  const raw = JSON.stringify({ input: { command: 'npm test' }, output: { stdout: 'all green', exitCode: 9876 } });
  const live = mountReactTree(summary('expanded', [message('x', raw, { status: 'running' })]));
  const dds = (m: ReturnType<typeof mountReactTree>) =>
    findElements(m.tree, el => el.type === 'dd').map(dd => extractNodeText(dd));
  expect(dds(live)).toEqual(expect.arrayContaining(['npm test', 'all green']));
  expect(dds(live)).not.toContain('9876');
  live.unmount();
  const done = mountReactTree(summary('expanded', [message('x', raw, { status: 'completed' })], 'completed'));
  expect(dds(done)).toContain('9876');
  done.unmount();

  const objectOutput = renderToString(summary('expanded', [message('y', '{"output":{"nested":{"k":7}}}')], 'completed'));
  expect(objectOutput).toContain('&quot;k&quot;: 7');
});

it('回复保留在 TimelineList 挂载切换时实时生效，失败/停止轮次不受 final-only 折叠', () => {
  browserFixture.activeEnv = new FakeBrowserEnv({});
  const m1 = message('m1', '阶段结论：端口占用', { role: 'assistant', toolName: null, seq: 2 });
  const m2 = message('m2', '最终回复：已修复', { role: 'assistant', toolName: null, seq: 3 });
  const messages = [message('tool1', 'ok', { seq: 1 }), m1, m2];
  const tree = (status: Turn['status'], retention: AppSettings['collapsedReplyRetention']) => (
    <TimelineList {...common} sessionId="s" turns={[{ ...turn, status }]} messages={messages}
      collapsedReplyRetention={retention} />
  );
  const countMsg = (mounted: ReturnType<typeof mountReactTree>, id: string) =>
    findElements(mounted.tree, el => el.props['data-message-id'] === id).length;
  const mounted = mountReactTree(tree('completed', 'conclusions'));
  try {
    expect(countMsg(mounted, 'm1')).toBe(1);
    expect(countMsg(mounted, 'm2')).toBe(1);
    mounted.update(tree('completed', 'final-only'));
    expect(countMsg(mounted, 'm1')).toBe(0);
    expect(countMsg(mounted, 'm2')).toBe(1);
    mounted.update(tree('failed', 'final-only'));
    expect(countMsg(mounted, 'm1')).toBe(1);
    expect(countMsg(mounted, 'm2')).toBe(1);
    mounted.update(tree('stopped', 'final-only'));
    expect(countMsg(mounted, 'm1')).toBe(1);
  } finally { mounted.unmount(); }

  expect(classifyTurnReplies({
    assistantMessages: [m1, m2], retention: 'final-only', turnStatus: 'stopped',
    hasInteractiveContent: () => false,
  }).asideMessages).toEqual([]);
  expect(classifyTurnReplies({
    assistantMessages: [m1, m2], retention: 'final-only', turnStatus: 'running',
    hasInteractiveContent: () => false,
  }).asideMessages).toEqual([m1]);
});

it('常规设置连真宿主 store 往返：未选时机切档不固化，显式时机跨档保留', async () => {
  // web tsconfig 不含 node 与 host 源码类型，运行时经 importActual 加载真 store 与真 fs 方法做内存盘隔离。
  const { default: fs } = await vi.importActual<{
    default: {
      existsSync: (p: unknown) => boolean;
      readFileSync: (p: unknown, encoding?: unknown) => string;
      mkdirSync: (p: unknown, options?: unknown) => unknown;
      writeFileSync: (p: unknown, data: unknown) => void;
      renameSync: (from: unknown, to: unknown) => void;
    };
  }>('node:fs');
  const { AppSettingsStore } = await vi.importActual<{
    AppSettingsStore: new (configPath: string) => {
      load(): AppSettings;
      update(patch: AppSettingsPatch): AppSettings;
    };
  }>('../../src/host/app-settings-schema');
  const base = { ...DEFAULT_HOST_APP_SETTINGS } as Record<string, unknown>;
  delete base.stepDisplayLevel;
  delete base.stepAutoCollapse;
  delete base.collapsedReplyRetention;
  let disk = JSON.stringify(base);
  let pending = '';
  vi.spyOn(fs, 'existsSync').mockReturnValue(true);
  vi.spyOn(fs, 'readFileSync').mockImplementation(() => disk);
  vi.spyOn(fs, 'mkdirSync').mockImplementation(() => undefined);
  vi.spyOn(fs, 'writeFileSync').mockImplementation((_name: unknown, value: unknown) => { pending = String(value); });
  vi.spyOn(fs, 'renameSync').mockImplementation((_from: unknown, to: unknown) => {
    if (!String(to).endsWith('settings.json')) throw new Error('unexpected rename target ' + String(to));
    disk = pending;
  });
  try {
    const store = new AppSettingsStore('settings.json');
    const updateSettings = vi.fn(async (patch: AppSettingsPatch) => store.update(patch));
    browserFixture.activeEnv = new FakeBrowserEnv({ updateSettings });
    let savedSettings = sanitizeSettings(store.load());
    let settings = savedSettings;
    const updateSettingsLatest = vi.fn(async (fn: (current: AppSettings) => AppSettings) => {
      const next = fn(settings);
      settings = next;
      const saved = await persistSettingsOrThrow(next, savedSettings);
      savedSettings = saved;
      settings = saved;
      return true;
    });
    const view = (current: AppSettings) => (
      <GeneralSettingsPane visible open={false} settings={current} appInfo={null} updateSettingsLatest={updateSettingsLatest} />
    );
    const mounted = mountReactTree(view(settings));
    async function choose(label: string, value: string) {
      const menu = findElements(mounted.tree, el => el.type === 'select' && el.props['aria-label'] === label)[0];
      expect(menu).toBeDefined();
      (menu!.props.onChange as (e: unknown) => void)({ target: { value } });
      for (let i = 0; i < 12; i++) await Promise.resolve();
      mounted.update(view(settings));
    }
    try {
      await choose('工作步骤展示', 'expanded');
      expect(settings).toMatchObject({ stepDisplayLevel: 'expanded', stepAutoCollapse: 'manual' });
      expect(store.load().stepAutoCollapse).toBe('manual');
      expect(JSON.parse(disk).stepAutoCollapse).toBeUndefined();

      await choose('工作步骤展示', 'standard');
      expect(settings.stepAutoCollapse).toBe('on-complete');
      expect(store.load().stepAutoCollapse).toBe('on-complete');

      await choose('工作步骤展示', 'expanded');
      await choose('工作步骤收起时机', 'on-complete');
      expect(JSON.parse(disk).stepAutoCollapse).toBe('on-complete');
      await choose('工作步骤展示', 'concise');
      expect(store.load().stepAutoCollapse).toBe('on-complete');
      expect(settings.stepAutoCollapse).toBe('on-complete');
      expect(updateSettings).toHaveBeenCalledTimes(5);
      expect(updateSettingsLatest).toHaveBeenCalledTimes(5);
    } finally { mounted.unmount(); }
  } finally { vi.restoreAllMocks(); }
});
