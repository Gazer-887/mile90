import { afterEach, expect, it, vi } from 'vitest';
import type { DirectEditorProps, EditorView } from 'prosemirror-view';
import { createInlineEditor, type CreateInlineEditorOptions } from '@renderer/components/chat/inline-markdown-editor';
import type * as ProseMirrorView from 'prosemirror-view';

const captured = vi.hoisted(() => ({ props: null as DirectEditorProps | null }));
vi.mock('prosemirror-view', async original => ({
  ...await original<typeof ProseMirrorView>(),
  EditorView: class {
    dom = new EventTarget();
    constructor(_mount: unknown, props: DirectEditorProps) { captured.props = props; }
    destroy() {}
  },
}));
vi.mock('@renderer/components/common/WindowFrame', () => ({ readWindowFrameHeight: () => 0 }));

function editor(options: Partial<CreateInlineEditorOptions> = {}) {
  const instance = createInlineEditor({
    mount: new EventTarget() as HTMLElement, initialMarkdown: '', placeholder: '',
    onChange: vi.fn(), onKeyDown: () => false, ...options,
  });
  const props = captured.props!;
  const view = { state: props.state, dispatch: vi.fn() } as unknown as EditorView;
  const paste = (files: File[], text = '', items: unknown[] = []) => props.handlePaste!.call(
    view, view, { clipboardData: { files, items, getData: () => text } } as unknown as ClipboardEvent,
    props.state.doc.slice(0, 0),
  );
  return { instance, props, view, paste };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('文件列表优先，空列表回退文件项，纯文本沿用默认、Markdown 与长文分支', () => {
  const onPasteFiles = vi.fn();
  const onPasteImages = vi.fn();
  const onPasteLongText = vi.fn();
  const { paste, instance, view } = editor({ onPasteFiles, onPasteImages, onPasteLongText });
  const ts = new File(['x'], 'a.ts');
  const md = new File(['x'], 'b.md');
  const png = new File(['x'], 'img.png', { type: 'image/png' });
  expect(paste([ts, md])).toBe(true);
  expect(paste([png, ts], '# heading')).toBe(true);
  expect(paste([], '', [{ kind: 'string' }, { kind: 'file', getAsFile: () => null },
    { kind: 'file', getAsFile: () => md }])).toBe(true);
  expect(onPasteFiles.mock.calls).toEqual([[[ts, md]], [[png, ts]], [[md]]]);
  expect(onPasteImages).not.toHaveBeenCalled();
  expect(view.dispatch).not.toHaveBeenCalled();
  expect(paste([], 'abc')).toBe(false);
  expect(paste([], '# Heading\n\n**strong**')).toBe(true);
  expect(view.dispatch).toHaveBeenCalledTimes(1);
  const long = 'x'.repeat(3200);
  expect(paste([], long)).toBe(true);
  expect(onPasteLongText).toHaveBeenCalledWith(long);
  instance.destroy();
  const legacy = editor({ onPasteImages });
  expect(legacy.paste([ts, png])).toBe(true);
  expect(onPasteImages).toHaveBeenCalledWith([png]);
  legacy.instance.destroy();
});

class PreviewElement extends EventTarget {
  className = '';
  style = {};
  dataset = {};
  children: PreviewElement[] = [];
  removed = false;
  append(...nodes: PreviewElement[]) { this.children.push(...nodes); }
  appendChild(node: PreviewElement) { this.append(node); }
  remove() { this.removed = true; }
  setAttribute() {}
  removeAttribute() {}
  querySelector() { return null; }
  matches() { return false; }
  getBoundingClientRect() { return { top: 80, bottom: 100, left: 100, width: 60, height: 30 }; }
}

it.each(['long_text_chip', 'quote_chip'])('%s 正文拖选越界不销毁，松开和 Esc 可关闭', kind => {
  vi.useFakeTimers();
  const body = new PreviewElement();
  vi.stubGlobal('Node', PreviewElement);
  vi.stubGlobal('window', Object.assign(new EventTarget(), { innerWidth: 900, innerHeight: 700, setTimeout, clearTimeout }));
  vi.stubGlobal('document', { body, createElement: () => new PreviewElement(), createElementNS: () => new PreviewElement() });
  const { props, view, instance } = editor();
  const node = props.state.schema.nodes[kind]!.create({
    fullText: 'full', excerpt: 'excerpt', side: { question: 'why', includeQuestion: false },
  });
  const chip = props.nodeViews![kind]!(node, view, () => 1, [], {} as never);
  chip.dom.dispatchEvent(new Event('mouseenter'));
  const card = body.children.at(-1)!;
  const content = card.children.find(el => el.className.includes('popover-body'))!;
  expect(content.className).toContain('select-text');
  expect(card.children.find(el => el !== content)?.className).toContain('select-none');
  content.dispatchEvent(Object.assign(new Event('mousedown'), { button: 0 }));
  chip.dom.dispatchEvent(new Event('blur'));
  card.dispatchEvent(new Event('mouseleave'));
  vi.advanceTimersByTime(300);
  expect(card.removed).toBe(false);
  window.dispatchEvent(new Event('mouseup'));
  vi.advanceTimersByTime(300);
  expect(card.removed).toBe(true);
  chip.dom.dispatchEvent(new Event('mouseenter'));
  expect(body.children.at(-1)?.removed).toBe(false);
  window.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Escape' }));
  expect(body.children.at(-1)?.removed).toBe(true);
  chip.destroy?.();
  instance.destroy();
});

function previewFixture() {
  vi.useFakeTimers();
  const body = new PreviewElement();
  vi.stubGlobal('Node', PreviewElement);
  vi.stubGlobal('window', Object.assign(new EventTarget(), { innerWidth: 900, innerHeight: 700, setTimeout, clearTimeout }));
  vi.stubGlobal('document', { body, createElement: () => new PreviewElement(), createElementNS: () => new PreviewElement() });
  return body;
}

it.each(['long_text_chip', 'quote_chip'])('%s 窗外松手未收到 mouseup 时，buttons=0 的 mouseleave 解除卡死并收起', kind => {
  const body = previewFixture();
  const { props, view, instance } = editor();
  const node = props.state.schema.nodes[kind]!.create({ fullText: 'full', excerpt: 'excerpt' });
  const chip = props.nodeViews![kind]!(node, view, () => 1, [], {} as never);
  chip.dom.dispatchEvent(new Event('mouseenter'));
  const card = body.children.at(-1)!;
  const content = card.children.find(el => el.className.includes('popover-body'))!;
  content.dispatchEvent(Object.assign(new Event('mousedown'), { button: 0 }));
  card.dispatchEvent(Object.assign(new Event('mouseleave'), { buttons: 1 }));
  vi.advanceTimersByTime(300);
  expect(card.removed).toBe(false);
  chip.dom.dispatchEvent(new Event('mouseenter'));
  card.dispatchEvent(Object.assign(new Event('mouseleave'), { buttons: 0 }));
  vi.advanceTimersByTime(300);
  expect(card.removed).toBe(true);
  chip.destroy?.();
  instance.destroy();
});

class CountedTarget extends EventTarget {
  private tracked = new Map<string, Set<EventListenerOrEventListenerObject>>();
  get count() {
    let total = 0;
    for (const set of this.tracked.values()) total += set.size;
    return total;
  }
  override addEventListener(type: string, fn: EventListenerOrEventListenerObject | null, opts?: boolean | AddEventListenerOptions) {
    if (fn) {
      if (!this.tracked.has(type)) this.tracked.set(type, new Set());
      this.tracked.get(type)!.add(fn);
    }
    super.addEventListener(type, fn, opts);
  }
  override removeEventListener(type: string, fn: EventListenerOrEventListenerObject | null, opts?: boolean | EventListenerOptions) {
    if (fn) this.tracked.get(type)?.delete(fn);
    super.removeEventListener(type, fn, opts);
  }
}

it.each(['long_text_chip', 'quote_chip'])('%s Esc 关闭阻止冒泡且销毁后 card/body/window 监听全清理', kind => {
  const body = previewFixture();
  const winTarget = Object.assign(new CountedTarget(), {
    innerWidth: 900, innerHeight: 700,
    setTimeout: (...args: Parameters<typeof setTimeout>) => setTimeout(...args),
    clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
  });
  vi.stubGlobal('window', winTarget);
  const { props, view, instance } = editor();
  const node = props.state.schema.nodes[kind]!.create({ fullText: 'full', excerpt: 'excerpt' });
  const chip = props.nodeViews![kind]!(node, view, () => 1, [], {} as never);
  const baselineWindowListeners = winTarget.count;
  chip.dom.dispatchEvent(new Event('mouseenter'));
  expect(winTarget.count).toBeGreaterThan(baselineWindowListeners);
  const esc = Object.assign(new Event('keydown', { cancelable: true }), { key: 'Escape' });
  winTarget.dispatchEvent(esc);
  expect(esc.defaultPrevented).toBe(true);
  expect(winTarget.count).toBe(baselineWindowListeners);
  chip.dom.dispatchEvent(new Event('mouseenter'));
  const card2 = body.children.at(-1)!;
  const content2 = card2.children.find(el => el.className.includes('popover-body'))!;
  chip.destroy?.();
  expect(winTarget.count).toBe(baselineWindowListeners);
  const timeoutSpy = vi.spyOn(winTarget, 'setTimeout');
  content2.dispatchEvent(Object.assign(new Event('mousedown'), { button: 0 }));
  card2.dispatchEvent(Object.assign(new Event('mouseleave'), { buttons: 0 }));
  card2.dispatchEvent(new Event('mouseenter'));
  winTarget.dispatchEvent(new Event('mouseup'));
  winTarget.dispatchEvent(new Event('blur'));
  vi.advanceTimersByTime(1000);
  expect(timeoutSpy).not.toHaveBeenCalled();
  expect(winTarget.count).toBe(baselineWindowListeners);
  instance.destroy();
});
