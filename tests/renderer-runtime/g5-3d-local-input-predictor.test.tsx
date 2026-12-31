import React from 'react';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import {
  activeUnmounts, browserFixture, FakeBrowserEnv, findElements, mountReactTree,
} from './plan18-stage2-ui-harness';
import { Composer, type ComposerProps } from '@renderer/components/chat/Composer';
import type { InlineMarkdownInputProps } from '@renderer/components/chat/InlineMarkdownInput';
import { predictLocalInput, type LocalPredictionContext } from '@renderer/utils/local-input-predictor';
import { TextSelection } from 'prosemirror-state';
import { redo, undo } from 'prosemirror-history';
import type * as ProseMirrorView from 'prosemirror-view';
import type * as ProseMirrorState from 'prosemirror-state';
import type * as InlineEditorModule from '@renderer/components/chat/inline-markdown-editor';
import type { InlineEditorHandle } from '@renderer/components/chat/inline-markdown-editor';
import type { Turn } from '@shared/contracts';

const pmViewHolder = vi.hoisted(() => ({
  last: null as null | {
    state: ProseMirrorState.EditorState;
    props: Record<string, unknown>;
    dom: EventTarget;
    focusCalls: number;
    destroyCalls: number;
    updateState(next: ProseMirrorState.EditorState): void;
    dispatch(tr: ProseMirrorState.Transaction): void;
  },
}));

vi.mock('prosemirror-view', async original => ({
  ...await original<typeof ProseMirrorView>(),
  EditorView: class {
    state: ProseMirrorState.EditorState;
    props: Record<string, unknown> & {
      dispatchTransaction?: (tr: ProseMirrorState.Transaction) => void;
    };
    dom: EventTarget;
    focusCalls = 0;
    destroyCalls = 0;
    constructor(_mount: unknown, props: Record<string, unknown>) {
      this.props = props as typeof this.props;
      this.state = this.props.state as ProseMirrorState.EditorState;
      this.dom = new EventTarget();
      pmViewHolder.last = this;
    }
    updateState(next: ProseMirrorState.EditorState) {
      this.state = next;
      this.props.state = next;
    }
    dispatch(tr: ProseMirrorState.Transaction) {
      this.props.dispatchTransaction?.call(this, tr);
    }
    setProps(next: Record<string, unknown>) {
      Object.assign(this.props, next);
      if (next.state) this.state = next.state as ProseMirrorState.EditorState;
    }
    focus() { this.focusCalls += 1; }
    destroy() { this.destroyCalls += 1; }
  },
}));
vi.mock('@renderer/components/common/WindowFrame', () => ({ readWindowFrameHeight: () => 0 }));

const base: LocalPredictionContext = {
  sessionId: 's', turnId: 't', lastTurnStatus: 'completed', draft: '',
  lastAssistantText: '实施方案如下', caretAtEnd: true,
};
const predict = (changes: Partial<LocalPredictionContext> = {}) => predictLocalInput({ ...base, ...changes });

describe('本地输入预测', () => {
  it('空框只根据上一轮明确线索建议，显式操作优先', () => {
    expect(predict()).toEqual({
      layer: 'empty', key: 's::t::empty::按上面的方案先完成第一步',
      displayText: '按上面的方案先完成第一步', insertText: '按上面的方案先完成第一步',
    });
    expect(predict({ draft: '  ', recentFiles: ['a'] })?.insertText).toContain('验证');
    expect(predict({ lastAssistantText: '审查结果' })?.insertText).toContain('审查');
    expect(predict({ lastAssistantText: '你好' })).toBeNull();
    expect(predict({ lastTurnStatus: 'failed' })).toBeNull();
    expect(predict({ lastTurnStatus: 'stopped' })?.insertText).toContain('整理');
    expect(predict({ hasExplicitActionBar: true })).toBeNull();
    expect(predict({ lastTurnStatus: 'stopped', hasExplicitActionBar: true })).toBeNull();
  });

  it('严格区分大小写，仅返回唯一剩余后缀', () => {
    const recentFiles = ['src/Foo.ts', 'D:\\work\\Bar.ts', 'src/Foo.ts'];
    expect(predict({ draft: '  Fo', recentFiles })).toEqual({
      layer: 'suffix', key: 's::t::suffix::o.ts', insertText: 'o.ts', displayText: 'o.ts',
    });
    expect(predict({ draft: 'src/', recentFiles })?.insertText).toBe('Foo.ts');
    expect(predict({ draft: 'Ba', recentFiles })?.insertText).toBe('r.ts');
    expect(predict({ draft: 'Fo', recentFiles: ['Foo', 'Fork'] })).toBeNull();
    for (const draft of ['foo', ' F', 'Foo.ts', 'FoX', 'Fo\n', '\nFo', 'D:']) {
      expect(predict({ draft, recentFiles })).toBeNull();
    }
    expect(predict({ draft: '请检' })?.insertText).toBe('查 ');
    expect(predict({ draft: '帮我', caretAtEnd: false })).toBeNull();
    expect(predict({ draft: '帮我', caretAtEnd: undefined })).toBeNull();
    expect(predictLocalInput({ ...base, draft: 'Ple' }, 'en-US')?.insertText).toBe('ase check ');
  });

  it('文件名敏感过滤与草稿敏感过滤各自独立可证，sk- 不误伤 task-/disk-', () => {
    // 前提校准 + 成对断言：同一前缀下普通文件名确实补全，敏感文件名才被剔除
    expect(predict({ draft: 'zz', recentFiles: ['zz-public-plan.md'] })?.insertText).toBe('-public-plan.md');
    expect(predict({ draft: 'zz', recentFiles: ['zz-secret-token-plan.md'] })).toBeNull();
    expect(predict({ draft: 'my', recentFiles: ['my-公开笔记.md'] })?.insertText).toBe('-公开笔记.md');
    for (const name of ['my-密码备份.md', 'my-密钥配置.md', 'my-口令记录.md', 'my-令牌列表.md']) {
      expect(predict({ draft: 'my', recentFiles: [name] }), name).toBeNull();
    }
    expect(predict({ draft: 'task-', recentFiles: ['task-12345.ts'] })?.insertText).toBe('12345.ts');
    expect(predict({ draft: 'disk-', recentFiles: ['disk-cleanup.ts'] })?.insertText).toBe('cleanup.ts');
    expect(predict({ draft: 'sk-', recentFiles: ['sk-plain.txt'] })).toBeNull();
    expect(predict({ draft: '前缀 sk-abcd1234' })).toBeNull();
  });

  it('所有让位条件对两层均生效，忽略键按会话与轮次隔离', () => {
    for (const draft of ['', '总结']) {
      const key = predict({ draft })!.key;
      const dismissedKeys = new Set([key]);
      expect(predict({ draft, dismissedKeys })).toBeNull();
      expect(predict({ draft, dismissedKeys, turnId: 'other' })).toBeTruthy();
      expect(predict({ draft, sessionId: null })).toBeNull();
      for (const guard of ['isRunning', 'disabled', 'isComposing', 'hasSelection', 'isSensitive',
        'voiceActive', 'slashMenuOpen', 'mentionMenuOpen']) {
        expect(predict({ draft, [guard]: true }), guard).toBeNull();
      }
    }
    for (const draft of ['API_KEY', 'password', 'secret', 'Token', 'sk-', '-----BEGIN']) {
      expect(predict({ draft, recentFiles: [draft + '.txt'] })).toBeNull();
    }
  });
});

let input: InlineMarkdownInputProps;
let atEnd = true;
let live = '';
vi.mock('@renderer/components/chat/InlineMarkdownInput', () => ({
  InlineMarkdownInput: (props: InlineMarkdownInputProps) => {
    input = props;
    live = props.value;
    if (props.selectionRef) props.selectionRef.current = {
      text: '', start: 0, end: 0, replace: vi.fn(), liveText: () => live, isCaretAtEnd: () => atEnd,
    };
    return null;
  },
}));

function press(key: string, init: Partial<KeyboardEvent> = {}) {
  const event = { key, preventDefault: vi.fn(), stopPropagation: vi.fn(), ...init } as KeyboardEvent;
  input.onKeyDown(event);
  return event.preventDefault;
}

function mount(draft = '') {
  browserFixture.activeEnv = new FakeBrowserEnv();
  atEnd = true;
  const saveDraft = vi.fn();
  const send = vi.fn();
  const props: ComposerProps = {
    draft, sessionId: 's', latestTurn: { sessionId: 's', id: 't', status: 'stopped' } as Turn,
    onDraftChange: saveDraft, onSend: send, permissionMode: 'ask', onPermissionModeChange: vi.fn(),
    providers: [], modelMetadata: [], selectedProviderId: null, selectedModelId: null,
    onSelectModel: vi.fn(), reasoningEffort: null, onReasoningEffortChange: vi.fn(),
    reasoningSliderEffect: 'stars', reducedMotion: false, onOpenProviderSettings: vi.fn(),
  };
  const mounted = mountReactTree(<Composer {...props} />);
  activeUnmounts.push(mounted.unmount);
  const update = (patch: Partial<ComposerProps>) => mounted.update(<Composer {...props} {...patch} />);
  const hint = () => findElements(mounted.tree, el => Boolean(el.props['data-local-prediction']) || el.props['data-prediction-announcement'] === 'suffix')[0];
  return { saveDraft, send, update, hint };
}

describe('输入台按键与草稿', () => {
  it('未采纳的灰字不进入编辑器、草稿保存入口或发送正文', async () => {
    const { saveDraft, send, hint } = mount('请检');
    expect(hint()?.props.role).toBe('status');
    expect(input.predictionSuffix).toBeTruthy();
    expect(input.value).toBe('请检');
    expect(saveDraft).not.toHaveBeenCalled();
    press('Enter');
    await vi.waitFor(() => expect(send).toHaveBeenCalledExactlyOnceWith('请检'));
    expect(saveDraft).toHaveBeenCalledExactlyOnceWith('');
  });

  it('Tab 只填入可编辑草稿，空框不接管右键', () => {
    const { saveDraft, send, hint, update } = mount();
    expect(hint()?.props['data-local-prediction']).toBe('empty');
    expect(press('ArrowRight')).not.toHaveBeenCalled();
    expect(press('Tab')).toHaveBeenCalledOnce();
    expect(saveDraft).toHaveBeenCalledExactlyOnceWith('继续整理上一轮的进展');
    update({ draft: saveDraft.mock.calls[0]![0] });
    expect(input.value).toBe('继续整理上一轮的进展');
    expect(hint()).toBeUndefined();
    expect(send).not.toHaveBeenCalled();
  });

  it('末尾右键采纳，光标移动、实时正文变化及修饰键不采纳', () => {
    const { saveDraft, send } = mount('  请检');
    atEnd = false;
    expect(press('ArrowRight')).not.toHaveBeenCalled();
    atEnd = true;
    live = '请检X';
    expect(press('Tab')).not.toHaveBeenCalled();
    live = '  请检';
    expect(press('Tab', { shiftKey: true })).not.toHaveBeenCalled();
    expect(press('ArrowRight')).toHaveBeenCalledOnce();
    expect(saveDraft).toHaveBeenCalledExactlyOnceWith('  请检查 ');
    expect(send).not.toHaveBeenCalled();
  });

  it('空框可点击，后缀只读，显式恢复和提及菜单不抢键', () => {
    const { update, hint, saveDraft, send } = mount();
    update({ hasExplicitActionBar: true });
    expect(hint()).toBeUndefined();
    update({});
    input.onAtMentionChange?.({ from: 1, to: 2, query: '' });
    expect(hint()).toBeUndefined();
    expect(press('Escape')).toHaveBeenCalledOnce();
    expect(saveDraft).not.toHaveBeenCalled();
    (hint()!.props.onClick as () => void)();
    expect(saveDraft).toHaveBeenCalledExactlyOnceWith('继续整理上一轮的进展');
    expect(send).not.toHaveBeenCalled();
    update({ draft: '请检' });
    expect(hint()?.type).toBe('div');
    expect(hint()?.props.onClick).toBeUndefined();
  });

  it('选区变化撤下后缀，回到末尾可用 Tab 采纳', async () => {
    const { hint, saveDraft, send } = mount('帮我');
    expect(hint()).toBeDefined();
    atEnd = false;
    const notify = () => browserFixture.activeEnv!.docListeners.get('selectionchange')!
      .forEach(listener => listener(new Event('selectionchange')));
    notify();
    await Promise.resolve();
    expect(hint()).toBeUndefined();
    atEnd = true;
    notify();
    await Promise.resolve();
    expect(press('Tab')).toHaveBeenCalledOnce();
    expect(saveDraft).toHaveBeenCalledExactlyOnceWith('帮我验证 ');
    expect(send).not.toHaveBeenCalled();
  });

  it('Esc 忽略后重绘不复现，切换会话不沿用上轮线索', () => {
    const { update, hint, saveDraft } = mount();
    expect(hint()).toBeDefined();
    update({ sessionId: 'another' });
    expect(hint()).toBeUndefined();
    update({});
    expect(press('Escape')).toHaveBeenCalledOnce();
    update({});
    expect(hint()).toBeUndefined();
    expect(saveDraft).not.toHaveBeenCalled();
  });

  it('会话切换在 Composer 层显式复位 IME 组合态，组合中 Esc 不误删建议', () => {
    const { hint, saveDraft, update } = mount('请检');
    expect(hint()).toBeDefined();
    expect(press('Escape', { isComposing: true })).not.toHaveBeenCalled();
    input.onCompositionChange?.(true);
    expect(hint()).toBeUndefined();
    update({ sessionId: 's2' });
    expect(input.predictionSuffix).toBeTruthy();
    update({ sessionId: 's' });
    expect(input.predictionSuffix).toBeTruthy();
    expect(press('Tab')).toHaveBeenCalledOnce();
    expect(saveDraft).toHaveBeenCalledExactlyOnceWith('请检查 ');
  });

  it('纯空白草稿按空框层原样填入建议，不留不可见前导空格；运行与禁用不让 Tab 误写', () => {
    const { hint, saveDraft, send, update } = mount('  ');
    expect(hint()?.props['data-local-prediction']).toBe('empty');
    expect(press('Tab')).toHaveBeenCalledOnce();
    expect(saveDraft).toHaveBeenCalledExactlyOnceWith('继续整理上一轮的进展');
    expect(send).not.toHaveBeenCalled();

    for (const patch of [{ isRunning: true }, { disabled: true }]) {
      update(patch);
      expect(hint()).toBeUndefined();
      expect(press('Tab')).not.toHaveBeenCalled();
    }
  });

  it('组合输入、凭证卡和斜杠菜单优先', () => {
    const { hint, saveDraft, update } = mount('请检');
    expect(hint()).toBeDefined();
    expect(press('Tab', { isComposing: true })).not.toHaveBeenCalled();
    expect(press('Tab', { keyCode: 229 })).not.toHaveBeenCalled();
    input.onCompositionChange?.(true);
    expect(hint()).toBeUndefined();
    input.onCompositionChange?.(false);
    expect(hint()).toBeDefined();
    update({ vaultRequest: true });
    expect(hint()).toBeUndefined();
    update({});
    input.onSlashCommandChange?.({ from: 1, to: 2, query: '' });
    expect(hint()).toBeUndefined();
    press('Escape');
    expect(saveDraft).not.toHaveBeenCalled();
  });
});

let realCreateInlineEditor: typeof InlineEditorModule.createInlineEditor;
beforeAll(async () => {
  const actual = await vi.importActual<typeof InlineEditorModule>(
    '@renderer/components/chat/inline-markdown-editor',
  );
  realCreateInlineEditor = actual.createInlineEditor;
});

function createRealEditor(initialMarkdown: string, options: {
  predictionSuffix?: () => string | undefined;
  onChange?: (markdown: string) => void;
  onCompositionChange?: (active: boolean) => void;
} = {}): { editor: InlineEditorHandle; view: NonNullable<typeof pmViewHolder.last> } {
  pmViewHolder.last = null;
  const editor = realCreateInlineEditor({
    mount: new EventTarget() as unknown as HTMLElement,
    initialMarkdown,
    placeholder: '',
    predictionSuffix: options.predictionSuffix,
    onChange: options.onChange ?? vi.fn(),
    onCompositionChange: options.onCompositionChange,
    onKeyDown: () => false,
  });
  const view = pmViewHolder.last!;
  return { editor, view };
}

describe('就地编辑器真入口：选区、组合态复位与误采纳撤销', () => {
  it('续写装饰只在光标末尾显示且不写入正文', () => {
    const { editor, view } = createRealEditor('请检', { predictionSuffix: () => '查改动' });
    const current = () => (view.props.decorations as (
      state: ProseMirrorState.EditorState,
    ) => ProseMirrorView.DecorationSet | null)(view.state)?.find() ?? [];
    const end = TextSelection.atEnd(view.state.doc);
    view.dispatch(view.state.tr.setSelection(end));
    expect(current().map(item => [item.from, item.to])).toEqual([[end.to, end.to]]);
    expect(editor.getMarkdown()).toBe('请检');
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 1)));
    expect(current()).toHaveLength(0);
    editor.destroy();
  });

  it('isCaretAtEnd 严格等于折叠末尾光标，非空选区与中间光标均为假', () => {
    const { editor, view } = createRealEditor('请检');
    const endPos = TextSelection.atEnd(view.state.doc).to;
    const select = (from: number, to = from) => {
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, from, to)));
    };
    select(endPos);
    expect(endPos).toBe(view.state.doc.content.size - 1);
    expect(editor.isCaretAtEnd()).toBe(true);
    select(endPos - 1);
    expect(editor.isCaretAtEnd()).toBe(false);
    select(1, endPos);
    expect(editor.isCaretAtEnd()).toBe(false);
    editor.destroy();
    expect(view.destroyCalls).toBe(1);
  });

  it('onCompositionChange 与内部 composing 在 end/blur/会话重置/destroy 可靠复位且不重复发假', () => {
    const onChange = vi.fn();
    const onCompositionChange = vi.fn();
    const { editor, view } = createRealEditor('', { onChange, onCompositionChange });
    const typeText = (text: string) => {
      const pos = view.state.selection.to;
      view.dispatch(view.state.tr.insertText(text, pos));
    };

    // 成对断言前提：非组合 blur 不回调；组合中回调确实发生且内部 composing 拦截 onChange
    view.dom.dispatchEvent(new Event('blur'));
    expect(onCompositionChange).not.toHaveBeenCalled();

    view.dom.dispatchEvent(new Event('compositionstart'));
    expect(onCompositionChange).toHaveBeenLastCalledWith(true);
    typeText('ni');
    expect(onChange).not.toHaveBeenCalled();
    view.dom.dispatchEvent(new Event('compositionend'));
    expect(onCompositionChange).toHaveBeenLastCalledWith(false);
    expect(onChange).toHaveBeenLastCalledWith('ni');

    // blur 复位后：再次 blur 不重复发 false，后续输入立即恢复 onChange（内部 composing 已清）
    view.dom.dispatchEvent(new Event('compositionstart'));
    const callsBeforeBlur = onCompositionChange.mock.calls.length;
    view.dom.dispatchEvent(new Event('blur'));
    expect(onCompositionChange).toHaveBeenLastCalledWith(false);
    view.dom.dispatchEvent(new Event('blur'));
    expect(onCompositionChange.mock.calls.length).toBe(callsBeforeBlur + 1);
    const changeCallsBeforeTyping = onChange.mock.calls.length;
    typeText('好');
    expect(onChange.mock.calls.length).toBe(changeCallsBeforeTyping + 1);

    // 会话切换 resetHistory 复位组合态并落在末尾
    view.dom.dispatchEvent(new Event('compositionstart'));
    editor.setMarkdown('新会话草稿', { resetHistory: true });
    expect(onCompositionChange).toHaveBeenLastCalledWith(false);
    expect(editor.liveText()).toBe('新会话草稿');
    expect(editor.isCaretAtEnd()).toBe(true);
    const changeCallsBeforeSessionType = onChange.mock.calls.length;
    typeText('哦');
    expect(onChange.mock.calls.length).toBe(changeCallsBeforeSessionType + 1);

    // destroy 复位组合态并解绑 DOM 监听
    view.dom.dispatchEvent(new Event('compositionstart'));
    expect(onCompositionChange).toHaveBeenLastCalledWith(true);
    editor.destroy();
    expect(onCompositionChange).toHaveBeenLastCalledWith(false);
    expect(view.destroyCalls).toBe(1);
    const callsAfterDestroy = onCompositionChange.mock.calls.length;
    view.dom.dispatchEvent(new Event('compositionstart'));
    view.dom.dispatchEvent(new Event('blur'));
    expect(onCompositionChange.mock.calls.length).toBe(callsAfterDestroy);
  });

  it('未采纳不进文档；采纳写入可 Ctrl+Z 撤销恢复且 externalSync 不回环触发 onChange', () => {
    const onChange = vi.fn();
    const { editor, view } = createRealEditor('Foo', { onChange });
    view.dispatch(view.state.tr.setSelection(TextSelection.atEnd(view.state.doc)));
    const p = predictLocalInput({
      sessionId: 's', draft: editor.liveText(), caretAtEnd: editor.isCaretAtEnd(),
      recentFiles: ['Foobar'],
    });
    expect(p?.insertText).toBe('bar');
    expect(editor.liveText()).toBe('Foo');
    expect(editor.getMarkdown()).toBe('Foo');
    expect(onChange).not.toHaveBeenCalled();

    // 与 Composer.acceptPrediction 相同的写入路径（外部同步，保留撤销历史）
    editor.setMarkdown('Foo' + p!.insertText);
    expect(editor.liveText()).toBe('Foobar');
    expect(editor.isCaretAtEnd()).toBe(true);
    expect(onChange).not.toHaveBeenCalled();

    expect(undo(view.state, tr => view.dispatch(tr))).toBe(true);
    expect(editor.liveText()).toBe('Foo');
    expect(redo(view.state, tr => view.dispatch(tr))).toBe(true);
    expect(editor.liveText()).toBe('Foobar');
    editor.destroy();
  });
});
