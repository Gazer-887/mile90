import {
  FakeBrowserEnv, browserFixture, mountReactTree, activeUnmounts, findElements,
  extractNodeText, makeTurn, makeMessage, textOf, monacoTracker,
} from './plan18-stage2-ui-harness';
import React from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

// 应用内确认弹窗在迷你渲染器里会经门户落到 fake body 之外；替身只保留标题与底部按钮，
// 让「取消不动、确认才执行」仍能在组件树内成对断言。
vi.mock('@renderer/components/ui/Dialog', async () => {
  const { createElement } = await import('react');
  return {
    ModalDialog: ({ open, title, footer }: { open?: boolean; title?: string; footer?: React.ReactNode }) =>
      open ? createElement('div', { role: 'dialog', 'aria-label': title ?? '' }, footer ?? null) : null,
  };
});
import type { FileChange } from '@shared/contracts';
import { setActiveLocale } from '@shared/i18n/index.js';
import {
  createEmptyWorkbenchLayout, type WorkbenchFileRename, type WorkbenchLayoutSnapshot,
  type WorkbenchTabState,
} from '@shared/workbench-window';
import { ComposerAttachments } from '../../src/renderer/src/components/chat/ComposerAttachments';
import { Composer } from '../../src/renderer/src/components/chat/Composer';
import { TimelineList } from '../../src/renderer/src/components/chat/TimelineList';
import {
  clearPendingEditorReveal, consumePendingEditorReveal, normalizeRevealPath,
  peekPendingEditorReveal, revealPathsMatch, setPendingEditorReveal,
  subscribePendingEditorReveal,
} from '../../src/renderer/src/components/workbench/editor-reveal-store';
import { ChangesPane } from '../../src/renderer/src/components/workbench/ChangesPane';
import { EditorPane } from '../../src/renderer/src/components/workbench/EditorPane';
import {
  __resetWorkbenchLayoutForTests, initWorkbenchLayout,
} from '../../src/renderer/src/services/workbench-layout-client';
import { RightWorkbench } from '../../src/renderer/src/components/workbench/RightWorkbench';
import {
  DetachedWorkbenchWindow,
} from '../../src/renderer/src/components/workbench/DetachedWorkbenchWindow';
import {
  FileTypeIcon, resolveFileIconSpec,
} from '../../src/renderer/src/components/common/file-icons';
import { resolveWorkbenchTabIcon } from '../../src/renderer/src/components/workbench/tab-meta';
import { ExplorerPane } from '../../src/renderer/src/components/workbench/ExplorerPane';

describe('Plan 18 U12: editor-reveal-store 与 EditorPane 模型挂载后消费待跳行', () => {
  it('editor-reveal-store 支持 set/peek/consume/nonce 校验与订阅广播', () => {
    const env = new FakeBrowserEnv();
    browserFixture.activeEnv = env;
    clearPendingEditorReveal();

    const received: Array<{ path: string; line: number; nonce: number }> = [];
    const unsub = subscribePendingEditorReveal((entry) => {
      received.push({ path: entry.path, line: entry.line, nonce: entry.nonce });
    });

    expect(normalizeRevealPath('Src\\\\App.TSX')).toBe('src/app.tsx');
    expect(revealPathsMatch('src/app.tsx', 'F:\\repo\\SRC\\app.tsx')).toBe(true);

    const entry = setPendingEditorReveal({
      sessionId: 'sess_12',
      path: 'src\\app.tsx',
      line: 27,
      column: 4,
    });
    expect(received).toEqual([{ path: 'src\\app.tsx', line: 27, nonce: entry.nonce }]);

    expect(peekPendingEditorReveal('sess_other', 'src/app.tsx')).toBeNull();
    expect(peekPendingEditorReveal('sess_12', 'F:/repo/src/app.tsx')?.nonce).toBe(entry.nonce);
    expect(consumePendingEditorReveal('sess_12', 'F:/repo/src/app.tsx', entry.nonce + 99)).toBeNull();
    expect(peekPendingEditorReveal('sess_12', 'src/app.tsx')).not.toBeNull();

    const consumed = consumePendingEditorReveal('sess_12', 'F:/repo/src/app.tsx', entry.nonce);
    expect(consumed).toMatchObject({ line: 27, column: 4, nonce: entry.nonce });
    expect(peekPendingEditorReveal('sess_12', 'src/app.tsx')).toBeNull();

    unsub();
  });

  it('EditorPane 在延迟文件读取与 Monaco 模型挂载完成后消费 pending reveal 并执行跳行与聚焦', async () => {
    let resolveFile!: (res: {
      path: string;
      content: string;
      encoding: 'utf-8';
      sha256: string;
      sizeBytes: number;
      truncated: boolean;
    }) => void;
    const readFileMock = vi.fn(
      () =>
        new Promise<{
          path: string;
          content: string;
          encoding: 'utf-8';
          sha256: string;
          sizeBytes: number;
          truncated: boolean;
        }>((res) => {
          resolveFile = res;
        }),
    );

    const env = new FakeBrowserEnv({
      workbenchReadFileRaw: readFileMock,
    });
    browserFixture.activeEnv = env;
    clearPendingEditorReveal();

    // 在 EditorPane 挂载且模型就绪前登记待跳行（模拟冷启动从对话区点开 file:line）
    const pending = setPendingEditorReveal({
      sessionId: 'sess_u12_pane',
      path: 'F:\\repo\\src\\app.tsx',
      line: 18,
      column: 5,
    });

    const mounted = mountReactTree(
      <EditorPane
        sessionId="sess_u12_pane"
        filePath="src/app.tsx"
        themeMode="light"
        active
      />,
    );
    activeUnmounts.push(() => mounted.unmount());
    await mounted.settle(env);

    expect(readFileMock).toHaveBeenCalledWith({ sessionId: 'sess_u12_pane', path: 'src/app.tsx' });
    // 模型尚未创建前不得提前消费掉 pending reveal
    expect(peekPendingEditorReveal('sess_u12_pane', 'src/app.tsx')?.nonce).toBe(pending.nonce);

    // 文件读回完成 -> 触发 loadMonaco -> 创建模型与编辑器 -> 挂载模型并消费 reveal
    resolveFile({
      path: 'src/app.tsx',
      content: 'export const x = 1;\n',
      encoding: 'utf-8',
      sha256: 'sha_123',
      sizeBytes: 20,
      truncated: false,
    });
    await mounted.settle(env);

    expect(monacoTracker.models).toHaveLength(1);
    expect(monacoTracker.editors).toHaveLength(1);
    const editor = monacoTracker.editors[0]!;
    expect(editor.getModel()).toBe(monacoTracker.models[0]);
    expect(editor.revealLineInCenter).toHaveBeenCalledWith(18);
    expect(editor.setPosition).toHaveBeenCalledWith({ lineNumber: 18, column: 5 });
    expect(editor.focus).toHaveBeenCalled();

    const attachIdx = editor.callOrder.indexOf('setModel:attach');
    const revealIdx = editor.callOrder.indexOf('revealLineInCenter:18');
    expect(attachIdx).toBeGreaterThan(-1);
    expect(revealIdx).toBeGreaterThan(attachIdx);
    expect(peekPendingEditorReveal('sess_u12_pane', 'src/app.tsx')).toBeNull();

    // 模型已挂载后再次触发实时跳行广播
    setPendingEditorReveal({
      sessionId: 'sess_u12_pane',
      path: 'src/app.tsx',
      line: 42,
      column: 2,
    });
    await mounted.settle(env);
    expect(editor.revealLineInCenter).toHaveBeenCalledWith(42);
    expect(editor.setPosition).toHaveBeenCalledWith({ lineNumber: 42, column: 2 });
  });
});

it.each([false, true])('编辑器连续改名保留原模型，保存回执跨工作台收起仍更新指纹（先重开：%s）', async (reopenBeforeReceipt) => {
  __resetWorkbenchLayoutForTests();
  const sessionId = 'rename-buffer-owner';
  const original = '先前内容';
  const olderDraft = '准备保存的缓冲';
  const latestDraft = '等待时继续输入';
  const oldPath = 'F:/isolated/old.txt';
  const middlePath = 'F:/isolated/middle.txt';
  const renamedPath = 'F:/isolated/final.txt';
  const baseline = createEmptyWorkbenchLayout();
  const readRaw = vi.fn(async (input: { path: string }) => ({
    path: input.path, content: original, encoding: 'utf-8', sha256: 'before-original', sizeBytes: 1, truncated: false,
  }));
  let returnSaved!: (value: { afterHash: string }) => void;
  let returnSecondSave!: (value: { afterHash: string }) => void;
  const write = vi.fn()
    .mockImplementationOnce(() => new Promise(resolve => { returnSaved = resolve; }))
    .mockImplementationOnce(() => new Promise(resolve => { returnSecondSave = resolve; }))
    .mockResolvedValueOnce({ afterHash: 'after-third' });
  let receiveLayout!: (snapshot: WorkbenchLayoutSnapshot, rename?: WorkbenchFileRename) => void;
  const env = new FakeBrowserEnv({
    listSessions: async () => [],
    workbenchLayoutGet: async () => baseline,
    onWorkbenchLayout: (listener: typeof receiveLayout) => { receiveLayout = listener; return () => undefined; },
    workbenchReadFileRaw: readRaw,
    workbenchWriteFile: write,
  });
  browserFixture.activeEnv = env;
  try {
    await initWorkbenchLayout();
    const renderEditor = (filePath: string) => <EditorPane sessionId={sessionId} filePath={filePath} themeMode="light" />;
    const mounted = mountReactTree(renderEditor(oldPath));
    let unmountEditor = () => mounted.unmount();
    activeUnmounts.push(() => unmountEditor());
    await mounted.settle(env);
    expect(readRaw).toHaveBeenCalledExactlyOnceWith({ sessionId, path: oldPath });
    expect(monacoTracker.models).toHaveLength(1);
    const model = monacoTracker.models[0]!;
    model.setValue(olderDraft);
    await mounted.settle(env);

    receiveLayout({ ...baseline, revision: 1 }, { fromPath: oldPath, toPath: middlePath, isDirectory: false, windows: true });
    receiveLayout({ ...baseline, revision: 2 }, { fromPath: middlePath, toPath: renamedPath, isDirectory: false, windows: true });
    mounted.update(renderEditor(renamedPath));
    await mounted.settle(env);
    expect(readRaw).toHaveBeenCalledTimes(1);
    expect(monacoTracker.models).toEqual([model]);
    expect(model.getValue()).toBe(olderDraft);
    const saveButton = (tree = mounted.tree) => findElements(tree, element => element.type === 'button' && extractNodeText(element) === '保存')[0];
    const clickSave = (tree = mounted.tree) => {
      const save = saveButton(tree);
      expect(save?.props.disabled).toBe(false);
      (save!.props.onClick as () => void)();
    };
    clickSave();
    expect(write).toHaveBeenCalledExactlyOnceWith({ sessionId, path: renamedPath, content: olderDraft, expectedBeforeHash: 'before-original' });
    model.setValue(latestDraft);
    returnSaved({ afterHash: 'after-first' });
    await mounted.settle(env);
    clickSave();
    await mounted.settle(env);
    expect(write).toHaveBeenNthCalledWith(2, { sessionId, path: renamedPath, content: latestDraft, expectedBeforeHash: 'after-first' });
    expect(model.getValue()).toBe(latestDraft);

    const cachedDraft = '收起工作台期间保留的内容';
    const finalPath = 'F:/isolated/reopened.txt';
    model.setValue(cachedDraft);
    await mounted.settle(env);
    mounted.unmount();
    unmountEditor = () => undefined;
    receiveLayout({ ...baseline, revision: 3 }, { fromPath: renamedPath, toPath: finalPath, isDirectory: false, windows: true });
    if (!reopenBeforeReceipt) {
      returnSecondSave({ afterHash: 'after-second' });
      await mounted.settle(env);
    }
    const reopened = mountReactTree(renderEditor(finalPath));
    unmountEditor = () => reopened.unmount();
    await reopened.settle(env);
    expect(readRaw).toHaveBeenCalledTimes(1);
    expect(monacoTracker.editors.at(-1)?.getModel()?.getValue()).toBe(cachedDraft);
    if (reopenBeforeReceipt) {
      expect(saveButton(reopened.tree)?.props.disabled).toBe(true);
      expect(write).toHaveBeenCalledTimes(2);
      returnSecondSave({ afterHash: 'after-second' });
      await reopened.settle(env);
    }
    clickSave(reopened.tree);
    await reopened.settle(env);
    expect(write).toHaveBeenNthCalledWith(3, { sessionId, path: finalPath, content: cachedDraft, expectedBeforeHash: 'after-second' });
  } finally { __resetWorkbenchLayoutForTests(); }
});

it.each(['打开的草稿', '打开的干净文件', '收起后的草稿'])('改名目标已有%s时，保留旧内容并拦截保存', async (mode) => {
  __resetWorkbenchLayoutForTests();
  const sessionId = `rename-target-${mode}`;
  const targetPath = 'F:/isolated/target.txt';
  const layout = createEmptyWorkbenchLayout();
  let receivedRename!: (snapshot: WorkbenchLayoutSnapshot, rename?: WorkbenchFileRename) => void;
  let disk = { content: '旧目标原文', sha256: 'same-content-hash' };
  const readRaw = vi.fn(async () => ({ path: targetPath, encoding: 'utf-8', truncated: false, ...disk }));
  const write = vi.fn(async () => ({ path: targetPath, afterHash: 'saved-to-new-file' }));
  const env = new FakeBrowserEnv({
    listSessions: async () => [],
    workbenchLayoutGet: async () => layout,
    onWorkbenchLayout: (listener: typeof receivedRename) => { receivedRename = listener; return () => undefined; },
    workbenchReadFileRaw: readRaw,
    workbenchWriteFile: write,
  });
  browserFixture.activeEnv = env;
  const renderEditor = (openNonce = 0) => <EditorPane sessionId={sessionId} filePath={targetPath} openNonce={openNonce} themeMode="light" />;
  let mounted: ReturnType<typeof mountReactTree> | undefined;
  const button = (label: string) => findElements(mounted?.tree, el => el.type === 'button' && extractNodeText(el).trim() === label)[0];
  try {
    await initWorkbenchLayout();
    mounted = mountReactTree(renderEditor());
    await mounted.settle(env);
    const model = () => monacoTracker.editors.at(-1)?.getModel();
    expect(readRaw).toHaveBeenCalledExactlyOnceWith({ sessionId, path: targetPath });
    expect(model()?.getValue()).toBe('旧目标原文');
    if (mode !== '打开的干净文件') {
      model()!.setValue('尚未保存的旧稿');
      await mounted.settle(env);
      expect(button('保存')?.props.disabled).toBe(false);
    }
    if (mode === '收起后的草稿') {
      mounted.unmount();
      mounted = undefined;
    }

    // 相同的文件字节也不能证明目标仍是打开时的那份文件。
    receivedRename({ ...layout, revision: 1 }, { fromPath: 'F:/isolated/source.txt', toPath: 'f:\\isolated\\TARGET.txt', isDirectory: false, windows: true });
    mounted ??= mountReactTree(renderEditor());
    await mounted.settle(env);
    expect(readRaw).toHaveBeenCalledTimes(1);
    expect(model()?.getValue()).toBe(mode === '打开的干净文件' ? '旧目标原文' : '尚未保存的旧稿');
    model()!.setValue('还想保留的旧稿');
    await mounted.settle(env);
    expect(button('保存')?.props.disabled).toBe(true);
    expect(monacoTracker.editors.at(-1)?.updateOptions).toHaveBeenLastCalledWith({ occurrencesHighlight: 'off' });
    (button('保存')!.props.onClick as () => void)();
    expect(write).not.toHaveBeenCalled();
    const closeOld = button('关闭旧副本');
    expect(closeOld).toBeDefined();
    const clickDialog = (label: string) => {
      const found = dialogButton(mounted?.tree, label);
      if (found) (found.props.onClick as () => void)();
    };
    (closeOld!.props.onClick as () => void)();
    await mounted.settle(env);
    clickDialog('取消');
    await mounted.settle(env);
    expect(model()?.getValue()).toBe('还想保留的旧稿');
    const again = button('关闭旧副本');
    if (again) (again.props.onClick as () => void)();
    await mounted.settle(env);
    clickDialog('放弃修改并关闭');
    await mounted.settle(env);

    disk = { content: '新文件当前内容', sha256: 'new-file-hash' };
    mounted.update(renderEditor(1));
    await mounted.settle(env);
    expect(readRaw).toHaveBeenCalledTimes(2);
    expect(model()?.getValue()).toBe(disk.content);
    expect(monacoTracker.editors.at(-1)?.updateOptions).toHaveBeenLastCalledWith({ occurrencesHighlight: 'singleFile' });
    model()!.setValue('确认过的新文件修改');
    await mounted.settle(env);
    expect(button('保存')?.props.disabled).toBe(false);
    (button('保存')!.props.onClick as () => void)();
    expect(write).toHaveBeenCalledExactlyOnceWith({ sessionId, path: targetPath, content: '确认过的新文件修改', expectedBeforeHash: disk.sha256 });
    await mounted.settle(env);
  } finally {
    mounted?.unmount();
    __resetWorkbenchLayoutForTests();
  }
});

it('同一编辑器的改名来源和已有目标保留各自草稿', async () => {
  __resetWorkbenchLayoutForTests();
  const sessionId = 'rename-two-drafts';
  const source = 'F:/isolated/source.txt';
  const target = 'F:/isolated/target.txt';
  const layout = createEmptyWorkbenchLayout();
  let receiveLayout!: (snapshot: WorkbenchLayoutSnapshot, rename?: WorkbenchFileRename) => void;
  const write = vi.fn();
  const env = new FakeBrowserEnv({
    listSessions: async () => [],
    workbenchLayoutGet: async () => layout,
    onWorkbenchLayout: (listener: typeof receiveLayout) => { receiveLayout = listener; return () => undefined; },
    workbenchReadFileRaw: async (input: { path: string }) => ({ path: input.path, content: '共有模板', encoding: 'utf-8', sha256: 'shared-template', truncated: false }),
    workbenchWriteFile: write,
  });
  browserFixture.activeEnv = env;
  const renderEditor = (filePath: string) => <EditorPane sessionId={sessionId} filePath={filePath} themeMode="light" />;
  await initWorkbenchLayout();
  const mounted = mountReactTree(renderEditor(source));
  try {
    await mounted.settle(env);
    const model = () => monacoTracker.editors.at(-1)?.getModel();
    model()!.setValue('来源草稿');
    await mounted.settle(env);
    mounted.update(renderEditor(target));
    await mounted.settle(env);
    model()!.setValue('已有目标草稿');
    await mounted.settle(env);
    expect(monacoTracker.models).toHaveLength(2);
    receiveLayout({ ...layout, revision: 1 }, { fromPath: source, toPath: target, isDirectory: false, windows: true });
    await mounted.settle(env);
    expect(model()?.getValue()).toBe('已有目标草稿');
    const save = () => findElements(mounted.tree, el => el.type === 'button' && extractNodeText(el).trim() === '保存')[0];
    expect(save()?.props.disabled).toBe(true);
    const sourceTab = findElements(mounted.tree, el => el.props.role === 'tab' && el.props['aria-label'] === 'source.txt（未保存）')[0];
    expect(sourceTab).toBeDefined();
    (sourceTab!.props.onClick as () => void)();
    await mounted.settle(env);
    expect(model()?.getValue()).toBe('来源草稿');
    expect(save()?.props.disabled).toBe(true);
    expect(write).not.toHaveBeenCalled();
  } finally {
    mounted.unmount();
    __resetWorkbenchLayoutForTests();
  }
});

it('工作台原地切换语言，旧布局默认名随之更新，文件名保持原样', async () => {
  const env = new FakeBrowserEnv({ listSessions: async () => [] });
  browserFixture.activeEnv = env;
  const baseTab = {
    pane: 'primary', selectedFilePath: null, selectedTurnId: null,
    sessionId: null, ptyId: null, dirty: false, detachedWindowId: null,
  } as const;
  const tabs: WorkbenchTabState[] = [
    { ...baseTab, id: 'new-tab', kind: 'menu', title: '新标签页' },
    { ...baseTab, id: 'file-tab', kind: 'editor', title: '编辑器', selectedFilePath: 'F:/repo/编辑器' },
  ];
  const mounted = mountReactTree(
    <RightWorkbench
      sessionId="locale-workbench" workspaceRoot="F:/repo" sessionFileChanges={[]} themeMode="light"
      tabs={tabs} activePrimaryTabId="new-tab" activeSecondaryTabId={null} splitOpen={false} isFullscreen={false}
      onAddTab={vi.fn()} onSelectTab={vi.fn()} onCloseTab={vi.fn()} onToggleSplit={vi.fn()}
      onToggleFullscreen={vi.fn()} onCloseWorkbench={vi.fn()}
    />,
  );
  const hasCloseButton = (label: string) => findElements(mounted.tree, (node) => node.props['aria-label'] === label).length === 1;
  try {
    await mounted.settle(env);
    expect(hasCloseButton('关闭页签 新标签页')).toBe(true);
    expect(extractNodeText(mounted.tree)).toContain('从这里开始');
    setActiveLocale('en-US');
    await mounted.settle(env);
    expect(hasCloseButton('Close tab New tab')).toBe(true);
    expect(hasCloseButton('Close tab 编辑器')).toBe(true);
    expect(extractNodeText(mounted.tree)).toContain('Start here');
    expect(extractNodeText(mounted.tree)).not.toContain('从这里开始');
    expect(tabs.map(({ title }) => title)).toEqual(['新标签页', '编辑器']);
  } finally {
    mounted.unmount();
    setActiveLocale('zh-CN');
  }
});

it.each([
  ['zh-CN', new Error('文件已被外部修改'), '保存', '重新载入磁盘版本'],
  ['en-US', new Error('The file was modified externally.'), 'Save', 'Reload from disk'],
  ['en-US', Object.assign(new Error('Save refused'), { code: 'APPROVAL_MISMATCH' }), 'Save', 'Reload from disk'],
] as const)('编辑器识别 %s 宿主保存冲突并保留草稿', async (locale, failure, saveLabel, reloadLabel) => {
  const filePath = 'F:/isolated/conflict.txt';
  const write = vi.fn().mockRejectedValue(failure);
  const read = vi.fn().mockResolvedValue({
    path: filePath, content: '磁盘原文', encoding: 'utf-8', sha256: 'baseline', truncated: false,
  });
  const env = new FakeBrowserEnv({ listSessions: async () => [], workbenchReadFileRaw: read, workbenchWriteFile: write });
  browserFixture.activeEnv = env;
  setActiveLocale(locale);
  const mounted = mountReactTree(<EditorPane sessionId={`save-conflict-${failure.message}`} filePath={filePath} themeMode="light" />);
  const button = (label: string) => findElements(mounted.tree, (node) => node.type === 'button' && extractNodeText(node).trim() === label)[0];
  try {
    await mounted.settle(env);
    const model = monacoTracker.editors.at(-1)?.getModel();
    expect(model?.getValue()).toBe('磁盘原文');
    model!.setValue('未保存的草稿');
    await mounted.settle(env);
    expect(button(saveLabel)?.props.disabled).toBe(false);
    (button(saveLabel)!.props.onClick as () => void)();
    await mounted.settle(env);
    expect(write).toHaveBeenCalledWith(expect.objectContaining({ expectedBeforeHash: 'baseline', content: '未保存的草稿' }));
    expect(button(reloadLabel)).toBeDefined();
    expect(model?.getValue()).toBe('未保存的草稿');
    expect(read).toHaveBeenCalledTimes(1);
  } finally {
    mounted.unmount();
    setActiveLocale('zh-CN');
  }
});

it('编辑器收到已落盘但登记失败（VALIDATION_ERROR + recoverable=false）时不误判为外部修改冲突也不提示重新载入', async () => {
  const filePath = 'F:/isolated/applied-record-fail.txt';
  const appliedErr = Object.assign(
    new Error('文件在磁盘上已被修改或删除（applied-record-fail.txt），但变更记录或快照关联写入数据库失败。操作已在磁盘生效，请勿重试写入或追加。'),
    { code: 'VALIDATION_ERROR', recoverable: false, detail: 'simulated-db-lock; snapshot=2026-12-30/x.full-6.bin' },
  );
  const write = vi.fn().mockRejectedValue(appliedErr);
  const read = vi.fn().mockResolvedValue({
    path: filePath, content: '磁盘原文', encoding: 'utf-8', sha256: 'baseline', truncated: false,
  });
  const env = new FakeBrowserEnv({ listSessions: async () => [], workbenchReadFileRaw: read, workbenchWriteFile: write });
  browserFixture.activeEnv = env;
  setActiveLocale('zh-CN');
  const mounted = mountReactTree(<EditorPane sessionId="save-applied-record-fail" filePath={filePath} themeMode="light" />);
  const button = (label: string) => findElements(mounted.tree, (node) => node.type === 'button' && extractNodeText(node).trim() === label)[0];
  try {
    await mounted.settle(env);
    const model = monacoTracker.editors.at(-1)?.getModel();
    model!.setValue('已写入的内容');
    await mounted.settle(env);
    (button('保存')!.props.onClick as () => void)();
    await mounted.settle(env);
    expect(extractNodeText(mounted.tree)).toContain('操作已在磁盘生效');
    expect(extractNodeText(mounted.tree)).not.toContain('请核对输入参数、路径或操作条件后重试');
    expect(button('重新载入磁盘版本')).toBeUndefined();
  } finally {
    mounted.unmount();
    setActiveLocale('zh-CN');
  }
});

it('更改面板恢复用户选中的改动，迟到刷新保留恢复记录', async () => {
  const change: FileChange = {
    id: 'change-side', sessionId: 'session-side', turnId: 'turn-side', callId: null,
    path: 'F:/repo/note.txt', previousPath: null, operation: 'modify',
    addedLines: 1, removedLines: 1, patch: '-原文\n+新内容',
    beforeHash: 'before', afterHash: 'after', isBinary: false, createdAt: '2026-12-01T00:00:00.000Z',
  };
  const initiallySelected: FileChange = { ...change, id: 'initial', path: 'F:/repo/initial.txt' };
  const changes = [initiallySelected, change];
  const restored: FileChange = { ...change, id: 'restored-side', patch: '-新内容\n+原文' };
  let releaseRead!: (changes: FileChange[]) => void;
  const load = vi.fn()
    .mockResolvedValueOnce(changes)
    .mockImplementationOnce(() => new Promise<FileChange[]>((resolve) => { releaseRead = resolve; }));
  const restore = vi.fn().mockResolvedValueOnce(undefined).mockResolvedValueOnce(restored);
  const env = new FakeBrowserEnv({ listSessions: async () => [], workbenchGetDiff: load });
  browserFixture.activeEnv = env;
  const mounted = mountReactTree(
    <ChangesPane sessionId={change.sessionId} selectedFilePath={initiallySelected.path} onRestoreChange={restore} />,
  );
  activeUnmounts.push(() => mounted.unmount());
  await mounted.settle(env);

  const panelText = () => extractNodeText(mounted.tree);
  const clickRestore = () => {
    const button = findElements(mounted.tree, (node) =>
      node.type === 'button' && extractNodeText(node.props.children as React.ReactNode) === '恢复')[0];
    expect(button?.props.disabled).toBe(false);
    (button!.props.onClick as () => void)();
  };
  expect(panelText()).toContain('共 2 项文件改动');
  const otherFile = findElements(mounted.tree, (node) => node.type === 'button' && node.props.title === change.path)[0];
  (otherFile!.props.onClick as () => void)();
  await mounted.settle(env);
  clickRestore();
  await mounted.settle(env);
  expect(restore).toHaveBeenNthCalledWith(1, change);
  expect(panelText()).toContain('共 2 项文件改动');

  const refresh = findElements(mounted.tree, (node) => node.props['aria-label'] === '刷新更改')[0];
  (refresh!.props.onClick as () => void)();
  expect(load).toHaveBeenCalledTimes(2);
  clickRestore();
  await mounted.settle(env);
  expect(restore).toHaveBeenNthCalledWith(2, change);
  expect(panelText()).toContain('共 3 项文件改动');
  releaseRead(changes);
  await mounted.settle(env);
  expect(panelText()).toContain('共 3 项文件改动');
});

describe('Plan 18 U13: FileTypeIcon 与 resolveWorkbenchTabIcon 跨工作台页签与聊天/输入台附件一致渲染', () => {
  it('RightWorkbench、DetachedWorkbenchWindow、ComposerAttachments 与 TimelineList 均呈现按文件类型区分的 FileTypeIcon', async () => {
    expect(resolveFileIconSpec('demo.ts').category).toBe('typescript');
    expect(resolveFileIconSpec('app.tsx').category).toBe('react');
    expect(resolveFileIconSpec('main.py').category).toBe('python');
    expect(resolveFileIconSpec('spec.pdf').category).toBe('pdf');
    expect(resolveFileIconSpec('bundle.zip').category).toBe('archive');
    expect(resolveFileIconSpec('report.docx').category).toBe('office-word');
    expect(resolveFileIconSpec('sheet.xlsx').category).toBe('office-sheet');
    expect(resolveFileIconSpec('deck.pptx').category).toBe('office-slide');
    expect(resolveFileIconSpec('.env.local').category).toBe('config');
    expect(resolveFileIconSpec('dir', { isDir: true, isOpen: true }).label).toBe('Open Folder');

    const tabs: WorkbenchTabState[] = [
      {
        id: 't_html',
        kind: 'editor',
        title: 'index.html',
        pane: 'primary',
        selectedFilePath: 'F:/repo/index.html',
        selectedTurnId: null,
        selectedPluginId: null,
        selectedSlotId: null,
        sessionId: null,
        ptyId: null,
        dirty: false,
        detachedWindowId: null,
      },
      {
        id: 't_tsx',
        kind: 'editor',
        title: 'App.tsx',
        pane: 'primary',
        selectedFilePath: 'F:/repo/src/App.tsx',
        selectedTurnId: null,
        selectedPluginId: null,
        selectedSlotId: null,
        sessionId: null,
        ptyId: null,
        dirty: false,
        detachedWindowId: null,
      },
      {
        id: 't_json',
        kind: 'editor',
        title: 'package.json',
        pane: 'primary',
        selectedFilePath: 'F:/repo/package.json',
        selectedTurnId: null,
        selectedPluginId: null,
        selectedSlotId: null,
        sessionId: null,
        ptyId: null,
        dirty: false,
        detachedWindowId: null,
      },
    ];

    const wbHtml = textOf(
      renderToString(
        <RightWorkbench
          sessionId="sess_u13"
          workspaceRoot="F:/repo"
          sessionFileChanges={[]}
          themeMode="light"
          tabs={tabs}
          activePrimaryTabId="t_html"
          activeSecondaryTabId={null}
          splitOpen={false}
          isFullscreen={false}
          onAddTab={vi.fn()}
          onSelectTab={vi.fn()}
          onCloseTab={vi.fn()}
          onToggleSplit={vi.fn()}
          onToggleFullscreen={vi.fn()}
          onCloseWorkbench={vi.fn()}
        />,
      ),
    );
    expect(wbHtml).toContain('data-icon-category="html"');
    expect(wbHtml).toContain('data-icon-category="react"');
    expect(wbHtml).toContain('data-icon-category="json"');

    // DetachedWorkbenchWindow 顶部独立页签同样展示 FileTypeIcon
    const detachedTab: WorkbenchTabState = {
      id: 't_det_py',
      kind: 'editor',
      title: 'train.py',
      pane: 'primary',
      selectedFilePath: 'F:/repo/train.py',
      selectedTurnId: null,
      selectedPluginId: null,
      selectedSlotId: null,
      sessionId: 'sess_u13',
      ptyId: null,
      dirty: false,
      detachedWindowId: 'win_det_1',
    };
    const env = new FakeBrowserEnv(
      {
        workbenchLayoutGet: async () => ({
          revision: 99,
          main: {
            tabs: [detachedTab],
            activePrimaryTabId: 't_det_py',
            activeSecondaryTabId: null,
            splitOpen: false,
          },
          detached: [],
        }),
        onWorkbenchLayout: () => () => undefined,
        workbenchLayoutGetWindowInfo: async () => ({
          role: 'detached',
          windowId: 'win_det_1',
          tabId: 't_det_py',
        }),
      },
      '?jsllWindow=detached&tabId=t_det_py&sessionId=sess_u13&baseTheme=light&theme=light',
    );
    browserFixture.activeEnv = env;
    const detMount = mountReactTree(<DetachedWorkbenchWindow />);
    activeUnmounts.push(() => detMount.unmount());
    await detMount.settle(env);

    expect(findElements(detMount.tree, (el) => el.props['data-icon-category'] === 'python').length).toBeGreaterThanOrEqual(1);
    expect(textOf(renderToString(<FileTypeIcon fileName="main.rs" />))).toContain('data-icon-category="rust"');

    // 非 editor 页签与无选定文件的 editor 页签回落 TAB_KIND_META
    const defaultEditorSvg = textOf(renderToString(<>{resolveWorkbenchTabIcon('editor', null)}</>));
    expect(defaultEditorSvg).toContain('data-icon-category="typescript"');

    // TimelineList 用户消息非图片附件同样使用 FileTypeIcon
    const tlHtml = textOf(
      renderToString(
        <TimelineList
          sessionId="sess_u13"
          turns={[makeTurn('t_icon', 'sess_u13')]}
          messages={[
            makeMessage({
              id: 'm_icon',
              sessionId: 'sess_u13',
              turnId: 't_icon',
              role: 'user',
              content: '请核对文档与压缩包',
              attachments: [
                {
                  id: 'a_doc',
                  kind: 'text',
                  path: 'docs/report.docx',
                  name: 'report.docx',
                  sha256: 'h1',
                  sizeBytes: 1024,
                  mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
                  createdAt: '2026-11-26T00:00:00.000Z',
                },
                {
                  id: 'a_zip',
                  kind: 'text',
                  path: 'dist/archive.zip',
                  name: 'archive.zip',
                  sha256: 'h2',
                  sizeBytes: 2048,
                  mimeType: 'application/zip',
                  createdAt: '2026-11-26T00:00:00.000Z',
                },
              ],
            }),
          ]}
          fileChanges={[]}
          approvalAudits={[]}
          onOpenFileDiff={vi.fn()}
        />,
      ),
    );
    expect(tlHtml).toContain('data-icon-category="office-word"');
    expect(tlHtml).toContain('data-icon-category="archive"');

    const caHtml = textOf(
      renderToString(
        <ComposerAttachments
          items={[
            {
              localId: 'c1',
              path: 'docs/spec.pdf',
              name: 'spec.pdf',
              kind: 'pdf',
              state: 'ok',
              attachment: {
                id: 'a_pdf',
                kind: 'pdf',
                path: 'docs/spec.pdf',
                name: 'spec.pdf',
                sha256: 'h3',
                sizeBytes: 512,
                mimeType: 'application/pdf',
                createdAt: '2026-11-26T00:00:00.000Z',
              },
              previewDataUrl: null,
              message: null,
            },
          ]}
          onRemove={vi.fn()}
        />,
      ),
    );
    expect(caHtml).toContain('data-icon-category="pdf"');
  });
});

const dialogButton = (tree: React.ReactNode, label: string) => {
  const dialog = findElements(tree, (el) => el.props.role === 'dialog')[0];
  return dialog
    ? findElements(dialog.props.children as React.ReactNode, (el) => el.type === 'button' && extractNodeText(el).trim() === label)[0]
    : undefined;
};

describe('桌面快捷操作回归', () => {
  it('资源管理器移入回收站等待人工确认，取消保留条目', async () => {
    const sessionId = 'sess_explorer_trash';
    const workspaceRoot = 'F:/repo';
    const filePath = `${workspaceRoot}/保留文件.txt`;
    const node = { name: '保留文件.txt', path: filePath, kind: 'file', children: [], childrenLoaded: true };
    const trash = vi.fn(async () => ({ trashed: true, path: filePath }));
    const env = new FakeBrowserEnv({
      listSessions: async () => [],
      workbenchReadTree: async () => trash.mock.calls.length ? [] : [node],
      workbenchTrashPath: trash,
    });
    browserFixture.activeEnv = env;
    const mounted = mountReactTree(<ExplorerPane sessionId={sessionId} workspaceRoot={workspaceRoot} />);
    activeUnmounts.push(() => mounted.unmount());
    await mounted.settle(env);

    const fileRow = () => findElements(mounted.tree, element => element.props['data-import-path'] === filePath)[0];
    const pressDelete = () => {
      const row = fileRow();
      expect(row?.props['aria-label']).toBe('文件 保留文件.txt');
      (row!.props.onKeyDown as (event: unknown) => void)({ key: 'Delete', preventDefault: vi.fn(), stopPropagation: vi.fn() });
    };
    pressDelete();
    await mounted.settle(env);
    expect(dialogButton(mounted.tree, '取消')).toBeDefined();
    expect(trash).not.toHaveBeenCalled();
    expect(fileRow()).toBeDefined();
    (dialogButton(mounted.tree, '取消')!.props.onClick as () => void)();
    await mounted.settle(env);
    expect(trash).not.toHaveBeenCalled();
    expect(fileRow()).toBeDefined();

    pressDelete();
    await mounted.settle(env);
    (dialogButton(mounted.tree, '移入回收站')!.props.onClick as () => void)();
    await mounted.settle(env);
    expect(trash).toHaveBeenCalledExactlyOnceWith({ sessionId, targetPath: filePath });
    expect(fileRow()).toBeUndefined();
  });


  it('资源树拖进对话走附件检测，拖回资源树不导入，Ctrl 拖拽走独立的原生桥接', async () => {
    const sessionId = 'sess_drag';
    const workspaceRoot = 'F:/repo';
    const filePath = `${workspaceRoot}/附件.txt`;
    const inspectAttachment = vi.fn(async () => ({
      state: 'ok',
      attachment: { id: 'attach', kind: 'file', name: '附件.txt', path: filePath, sizeBytes: 3, mimeType: 'text/plain' },
      imageDataUrl: null,
      message: null,
    }));
    const workbenchImportFiles = vi.fn();
    const workbenchStartDrag = vi.fn(async () => undefined);
    let resolvedNativePath = 'f:\\REPO\\附件.txt';
    const env = new FakeBrowserEnv({
      listSessions: async () => [],
      workbenchReadTree: async () => [{ name: '附件.txt', path: filePath, kind: 'file', children: [], childrenLoaded: true }],
      workbenchImportFiles, workbenchStartDrag, inspectAttachment,
      getPathForFile: () => resolvedNativePath,
    });
    browserFixture.activeEnv = env;
    const mounted = mountReactTree(
      <>
        <ExplorerPane sessionId={sessionId} workspaceRoot={workspaceRoot} />
        <Composer
          sessionId={sessionId} workspaceRoot={workspaceRoot} draft="" onDraftChange={vi.fn()}
          onSend={vi.fn()} onSendAttachments={vi.fn()} permissionMode="ask" onPermissionModeChange={vi.fn()}
          providers={[]} modelMetadata={[]} selectedProviderId={null} selectedModelId={null}
          onSelectModel={vi.fn()} reasoningEffort={null} onReasoningEffortChange={vi.fn()}
          reasoningSliderEffect="stars" reducedMotion={false} onOpenProviderSettings={vi.fn()}
        />
      </>,
    );
    activeUnmounts.push(() => mounted.unmount());
    await mounted.settle(env);
    const row = findElements(mounted.tree, (el) => el.props['data-import-path'] === filePath)[0]!;
    const tree = findElements(mounted.tree, (el) => el.props['aria-label'] === '工作区文件树')[0]!;
    const composer = findElements(mounted.tree, (el) =>
      typeof el.props.className === 'string' && el.props.className.startsWith('composer-surface'))[0]!;
    expect(row.props.draggable).toBe(true);
    const mime = new Map<string, string>();
    const transfer = {
      get types() { return [...mime.keys()]; },
      files: [],
      setData(type: string, data: string) { mime.set(type, data); },
      getData(type: string) { return mime.get(type) ?? ''; },
    };
    const dragStart = row.props.onDragStart as (event: unknown) => void;
    const prevented = vi.fn();
    dragStart({ dataTransfer: transfer, ctrlKey: false, preventDefault: prevented });
    expect(workbenchStartDrag).not.toHaveBeenCalled();

    const drop = { dataTransfer: transfer, preventDefault: vi.fn(), stopPropagation: vi.fn() };
    (tree.props.onDrop as (event: unknown) => void)(drop);
    (composer.props.onDrop as (event: unknown) => void)(drop);
    await mounted.settle(env);
    expect(workbenchImportFiles).not.toHaveBeenCalled();
    expect(inspectAttachment).toHaveBeenCalledWith({ sessionId, workspaceRoot, path: filePath });
    expect(findElements(mounted.tree, (el) => el.props['aria-label'] === '预览 附件.txt')).toHaveLength(1);

    mime.clear();
    dragStart({ dataTransfer: transfer, ctrlKey: true, preventDefault: prevented });
    expect(prevented).toHaveBeenCalledTimes(1);
    expect(workbenchStartDrag).toHaveBeenCalledWith({ sessionId, path: filePath });
    expect(transfer.types).toEqual([]);
    (tree.props.onDrop as (event: unknown) => void)({
      ...drop, dataTransfer: { types: ['Files'], files: [new File(['abc'], '附件.txt')] },
    });
    expect(workbenchImportFiles).not.toHaveBeenCalled();

    // 原生拖出的非图片文件回落到 Composer 时：经 inspectAttachment 映射回真实工作区路径并去重
    resolvedNativePath = 'F:/appdata/storage/drag-staging/0123456789abcdef0123456789abcdef/附件.txt';
    (composer.props.onDrop as (event: unknown) => void)({
      ...drop, dataTransfer: { types: ['Files'], files: [new File(['abc'], '附件.txt')] },
    });
    await mounted.settle(env);
    expect(inspectAttachment).toHaveBeenCalledWith({
      sessionId,
      workspaceRoot,
      path: resolvedNativePath,
    });
    expect(findElements(mounted.tree, (el) => el.props['aria-label'] === '预览 附件.txt')).toHaveLength(1);

    // 当 getAppInfo() 明确告知原生外部拖出降级不可用时，隐藏 Ctrl 拖拽提示且按住 Ctrl 回落到应用内拖拽
    workbenchStartDrag.mockClear();
    const degradedEnv = new FakeBrowserEnv({
      listSessions: async () => [],
      workbenchReadTree: async () => [{ name: '附件.txt', path: filePath, kind: 'file', children: [], childrenLoaded: true }],
      workbenchImportFiles,
      workbenchStartDrag,
      inspectAttachment,
      getAppInfo: async () => ({ nativeWorkbenchDragAvailable: false }),
    });
    browserFixture.activeEnv = degradedEnv;
    const degradedMounted = mountReactTree(<ExplorerPane sessionId={sessionId} workspaceRoot={workspaceRoot} />);
    activeUnmounts.push(() => degradedMounted.unmount());
    await degradedMounted.settle(degradedEnv);
    const degradedRow = findElements(degradedMounted.tree, (el) => el.props['data-import-path'] === filePath)[0]!;
    expect(String(degradedRow.props.title ?? '')).not.toContain('按住 Ctrl 可拖到外部应用');
    mime.clear();
    const degradedPrevented = vi.fn();
    (degradedRow.props.onDragStart as (event: unknown) => void)({
      dataTransfer: transfer,
      ctrlKey: true,
      preventDefault: degradedPrevented,
    });
    expect(workbenchStartDrag).not.toHaveBeenCalled();
    expect(degradedPrevented).not.toHaveBeenCalled();
    expect(transfer.types.length).toBeGreaterThan(0);
  });


  it('拖入带原生路径的 png 图片优先走 inspectAttachment 并对重复拖入去重，无路径图片仍走 savePastedImage', async () => {
    const sessionId = 'sess_img_drop';
    const workspaceRoot = 'F:/repo';
    const imagePath = `${workspaceRoot}/pic.png`;
    const inspectAttachment = vi.fn(async () => ({
      state: 'ok',
      attachment: { id: 'attach-img', kind: 'image', name: 'pic.png', path: imagePath, sizeBytes: 8, mimeType: 'image/png' },
      imageDataUrl: 'data:image/png;base64,iVBORw0KGgo=',
      message: null,
    }));
    const savePastedImage = vi.fn(async () => ({ path: 'F:/repo/.tmp/fallback.png', error: null }));
    let nativePath: string | null = 'f:\\REPO\\pic.png';
    const env = new FakeBrowserEnv({
      listSessions: async () => [],
      inspectAttachment,
      savePastedImage,
      getPathForFile: () => nativePath,
    });
    browserFixture.activeEnv = env;
    const mounted = mountReactTree(
      <Composer
        sessionId={sessionId} workspaceRoot={workspaceRoot} draft="" onDraftChange={vi.fn()}
        onSend={vi.fn()} onSendAttachments={vi.fn()} permissionMode="ask" onPermissionModeChange={vi.fn()}
        providers={[]} modelMetadata={[]} selectedProviderId={null} selectedModelId={null}
        onSelectModel={vi.fn()} reasoningEffort={null} onReasoningEffortChange={vi.fn()}
        reasoningSliderEffect="stars" reducedMotion={false} onOpenProviderSettings={vi.fn()}
      />,
    );
    activeUnmounts.push(() => mounted.unmount());
    await mounted.settle(env);
    const composer = findElements(mounted.tree, (el) =>
      typeof el.props.className === 'string' && el.props.className.startsWith('composer-surface'))[0]!;

    const pngFile1 = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], 'pic.png', { type: 'image/png' });
    (composer.props.onDrop as (event: unknown) => void)({
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
      dataTransfer: { types: ['Files'], files: [pngFile1] },
    });
    await mounted.settle(env);
    expect(inspectAttachment).toHaveBeenCalledTimes(1);
    expect(inspectAttachment).toHaveBeenCalledWith({ sessionId, workspaceRoot, path: 'f:\\REPO\\pic.png' });
    expect(savePastedImage).not.toHaveBeenCalled();
    expect(findElements(mounted.tree, (el) => el.props['aria-label'] === '预览 pic.png')).toHaveLength(1);

    // 同一张本地图片从原生拖出拷贝再次拖回时应去重而不重复保存粘贴副本
    nativePath = 'F:/appdata/storage/drag-staging/0123456789abcdef0123456789abcdef/pic.png';
    (composer.props.onDrop as (event: unknown) => void)({
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
      dataTransfer: { types: ['Files'], files: [pngFile1] },
    });
    await mounted.settle(env);
    expect(inspectAttachment).toHaveBeenCalledTimes(2);
    expect(savePastedImage).not.toHaveBeenCalled();
    expect(findElements(mounted.tree, (el) => el.props['aria-label'] === '预览 pic.png')).toHaveLength(1);

    // 无原生路径的纯内存/虚拟图片 File 回退到 savePastedImage
    nativePath = null;
    const pathlessPng = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], 'clip.png', { type: 'image/png' });
    (composer.props.onDrop as (event: unknown) => void)({
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
      dataTransfer: { types: ['Files'], files: [pathlessPng] },
    });
    await mounted.settle(env);
    expect(savePastedImage).toHaveBeenCalledTimes(1);
  });
});
