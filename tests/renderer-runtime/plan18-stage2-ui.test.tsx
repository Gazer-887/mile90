import {
  FakeBrowserEnv, browserFixture, mountReactTree, activeUnmounts, findElements,
  inlineEditorRecords, extractNodeText, makeTurn, makeMessage, textOf,
} from './plan18-stage2-ui-harness';
import React from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { MessageAttachment } from '@shared/contracts';
import type { PluginSummary } from '@shared/plugin';
import {
  encodeComposerDraft, type AnnotationChipItem, type TopLongTextItem,
} from '@shared/composer-chips';
import { SafeTextRenderer } from '../../src/renderer/src/components/common/SafeTextRenderer';
import {
  computeSelectionOffsetsInElement,
} from '../../src/renderer/src/components/chat/MessageSelectionPopover';
import { AttachmentPreview } from '../../src/renderer/src/components/chat/AttachmentPreview';
import { ComposerAttachments } from '../../src/renderer/src/components/chat/ComposerAttachments';
import type { ComposerAttachment } from '../../src/renderer/src/components/chat/composer-model';
import { Composer } from '../../src/renderer/src/components/chat/Composer';
import { TimelineList } from '../../src/renderer/src/components/chat/TimelineList';
import { PluginSlotRenderer } from '../../src/renderer/src/components/plugins/PluginSlotRenderer';

describe('Plan 18 U02: Composer 原子清空、切会话草稿隔离与零自回声同步', () => {
  it('triggerSend 同步执行 clearForSubmit：未 await 完成即清空草稿/上栏/批注并广播清空', async () => {
    const env = new FakeBrowserEnv();
    browserFixture.activeEnv = env;

    let resolveSend!: () => void;
    const sendPromise = new Promise<void>((res) => {
      resolveSend = res;
    });
    const onSend = vi.fn((_text?: string) => sendPromise);
    const annotations: AnnotationChipItem[] = [
      { id: 'ann_1', index: 1, messageId: 'm_1', excerpt: '需要检查的函数', comment: '补测试' },
    ];
    const topLongTexts: TopLongTextItem[] = [
      { id: 'lt_1', label: '长日志', fullText: 'L'.repeat(3200), charCount: 3200 },
    ];
    let currentDraft = encodeComposerDraft({
      text: '请按注释修复问题',
      annotations,
      topLongTexts,
    });

    const renderComposer = () => (
      <Composer
        sessionId="sess_u02"
        draft={currentDraft}
        onDraftChange={onDraftChange}
        onSend={onSend}
        permissionMode="ask"
        onPermissionModeChange={vi.fn()}
        providers={[]}
        modelMetadata={[]}
        selectedProviderId={null}
        selectedModelId={null}
        onSelectModel={vi.fn()}
        reasoningEffort={null}
        onReasoningEffortChange={vi.fn()}
        reasoningSliderEffect="stars"
        reducedMotion={false}
        onOpenProviderSettings={vi.fn()}
      />
    );

    const onDraftChange = vi.fn((next: string) => {
      currentDraft = next;
      mounted.update(renderComposer());
    });

    const mounted = mountReactTree(renderComposer());
    activeUnmounts.push(() => mounted.unmount());
    await vi.dynamicImportSettled();
    await mounted.settle(env);

    expect(findElements(mounted.tree, (el) => el.props['data-composer-tier'] === 'top')).toHaveLength(1);
    expect(findElements(mounted.tree, (el) => el.props['data-testid'] === 'composer-annotations-pill')).toHaveLength(1);

    const sendBtn = findElements(
      mounted.tree,
      (el) => el.type === 'button' && el.props['aria-label'] === '发送消息',
    )[0];
    expect(sendBtn).toBeDefined();
    expect(sendBtn!.props.disabled).toBe(false);

    // 触发发送：Promise 尚未 resolve，原子清空必须已同步生效
    (sendBtn!.props.onClick as () => void)();
    mounted.flush();

    expect(onSend).toHaveBeenCalledTimes(1);
    const sentPayload = onSend.mock.calls[0]![0] as string;
    expect(sentPayload).toContain('JSL_ANNOTATIONS_V1');
    expect(sentPayload).toContain('JSL_LONG_TEXT_V1');
    expect(sentPayload).toContain('请按注释修复问题');

    // clearForSubmit 在 await onSend 之前已清零
    expect(onDraftChange).toHaveBeenCalledWith('');
    expect(inlineEditorRecords.at(-1)?.clearedCount).toBeGreaterThanOrEqual(1);
    expect(inlineEditorRecords.at(-1)?.resetHistoryCalls).toBeGreaterThanOrEqual(1);
    expect(findElements(mounted.tree, (el) => el.props['data-composer-tier'] === 'top')).toHaveLength(0);
    expect(findElements(mounted.tree, (el) => el.props['data-testid'] === 'composer-annotations-pill')).toHaveLength(0);
    expect(
      env.dispatchedEvents.some(
        (ev) =>
          ev.type === 'jsll:annotations-sync' &&
          (ev.detail as { source?: string; annotations?: unknown[] }).source === 'composer' &&
          (ev.detail as { annotations?: unknown[] }).annotations?.length === 0,
      ),
    ).toBe(true);

    resolveSend();
    await mounted.settle(env);
  });

  it('会话切换隔离上栏草稿/批注并中止旧会话在途润色，晚到结果绝不串写新会话', async () => {
    let resolvePolish!: (v: { ok: boolean; text: string; providerId: null; modelId: null }) => void;
    const polishSpy = vi.fn(
      () =>
        new Promise<{ ok: boolean; text: string; providerId: null; modelId: null }>((res) => {
          resolvePolish = res;
        }),
    );
    const cancelPolishSpy = vi.fn(async () => ({ canceled: true }));

    const env = new FakeBrowserEnv({
      polishText: polishSpy,
      cancelPolish: cancelPolishSpy,
    });
    browserFixture.activeEnv = env;

    const draftA = encodeComposerDraft({
      text: '会话A的原始正文',
      annotations: [{ id: 'a1', index: 1, messageId: 'm1', excerpt: '旧片段', comment: '旧批注' }],
      topLongTexts: [{ id: 'ltA', label: '会话A长文本', fullText: 'A'.repeat(3100), charCount: 3100 }],
    });
    const onDraftChange = vi.fn();

    const makeComposerEl = (sid: string, draft: string) => (
      <Composer
        sessionId={sid}
        draft={draft}
        onDraftChange={onDraftChange}
        onSend={vi.fn()}
        permissionMode="ask"
        onPermissionModeChange={vi.fn()}
        providers={[]}
        modelMetadata={[]}
        selectedProviderId={null}
        selectedModelId={null}
        onSelectModel={vi.fn()}
        reasoningEffort={null}
        onReasoningEffortChange={vi.fn()}
        reasoningSliderEffect="stars"
        reducedMotion={false}
        onOpenProviderSettings={vi.fn()}
      />
    );

    const mounted = mountReactTree(makeComposerEl('sess_A', draftA));
    activeUnmounts.push(() => mounted.unmount());
    await mounted.settle(env);

    expect(extractNodeText(mounted.tree)).toContain('会话A长文本');
    expect(extractNodeText(mounted.tree)).toContain('1 条批注');

    // 打开润色菜单并触发「优化」请求（保持挂起）
    const polishTrigger = findElements(
      mounted.tree,
      (el) => el.type === 'button' && el.props['aria-label'] === '润色输入内容',
    )[0];
    expect(polishTrigger).toBeDefined();
    (polishTrigger!.props.onClick as () => void)();
    mounted.flush();

    const rewriteBtn = findElements(
      mounted.tree,
      (el) => el.type === 'button' && el.props.role === 'menuitem' && extractNodeText(el) === '优化',
    )[0];
    expect(rewriteBtn).toBeDefined();
    (rewriteBtn!.props.onClick as () => void)();
    mounted.flush();
    expect(polishSpy).toHaveBeenCalledTimes(1);

    // 切换到 sess_B（空草稿）
    onDraftChange.mockClear();
    mounted.update(makeComposerEl('sess_B', ''));
    await mounted.settle(env);

    expect(cancelPolishSpy).toHaveBeenCalledTimes(1);
    expect(findElements(mounted.tree, (el) => el.props['data-composer-tier'] === 'top')).toHaveLength(0);
    expect(extractNodeText(mounted.tree)).not.toContain('会话A长文本');
    expect(extractNodeText(mounted.tree)).not.toContain('1 条批注');

    // 晚到的 sess_A 润色结果返回：绝不污染 sess_B
    resolvePolish({ ok: true, text: '会话A晚到润色结果', providerId: null, modelId: null });
    await mounted.settle(env);
    expect(extractNodeText(mounted.tree)).not.toContain('会话A晚到润色结果');
    expect(onDraftChange).not.toHaveBeenCalled();
  });

  it('Composer 与 TimelineList 共享窗口事件总线双向同步批注且零自回声死循环', async () => {
    const env = new FakeBrowserEnv();
    browserFixture.activeEnv = env;

    let draft = '';
    const onDraftChange = vi.fn((next: string) => {
      draft = next;
      renderBoth();
    });

    const turns = [makeTurn('t_1', 'sess_sync')];
    const messages = [
      makeMessage({
        id: 'msg_a1',
        sessionId: 'sess_sync',
        turnId: 't_1',
        role: 'assistant',
        content: '这是需要重点核查的逻辑实现。',
      }),
    ];

    const renderBoth = () => {
      mounted.update(
        <div>
          <TimelineList
            sessionId="sess_sync"
            turns={turns}
            messages={messages}
            fileChanges={[]}
            approvalAudits={[]}
            onOpenFileDiff={vi.fn()}
          />
          <Composer
            sessionId="sess_sync"
            draft={draft}
            onDraftChange={onDraftChange}
            onSend={vi.fn()}
            permissionMode="ask"
            onPermissionModeChange={vi.fn()}
            providers={[]}
            modelMetadata={[]}
            selectedProviderId={null}
            selectedModelId={null}
            onSelectModel={vi.fn()}
            reasoningEffort={null}
            onReasoningEffortChange={vi.fn()}
            reasoningSliderEffect="stars"
            reducedMotion={false}
            onOpenProviderSettings={vi.fn()}
          />
        </div>,
      );
    };

    const mounted = mountReactTree(<div />);
    activeUnmounts.push(() => mounted.unmount());
    renderBoth();
    await mounted.settle(env);

    // 1. 来自其他会话的同步事件应被两侧忽略
    env.dispatchedEvents.length = 0;
    onDraftChange.mockClear();
    (globalThis.window as Window).dispatchEvent(
      new CustomEvent('jsll:annotations-sync', {
        detail: {
          sessionId: 'sess_other',
          source: 'timeline',
          annotations: [{ id: 'x', index: 1, messageId: 'm', excerpt: '重点核查', comment: '串台' }],
        },
      }),
    );
    mounted.flush();
    expect(onDraftChange).not.toHaveBeenCalled();
    expect(findElements(mounted.tree, (el) => el.props['data-testid'] === 'composer-annotations-pill')).toHaveLength(0);

    // 2. TimelineList 侧发出 source: 'timeline' 同步 -> Composer 仅同步一次且不回发 source: 'composer'
    env.dispatchedEvents.length = 0;
    onDraftChange.mockClear();
    const annFromTimeline: AnnotationChipItem = {
      id: 'ann_tl_1',
      index: 1,
      messageId: 'msg_a1',
      excerpt: '重点核查',
      comment: '改成纯函数',
      startOffset: 4,
      endOffset: 8,
    };
    (globalThis.window as Window).dispatchEvent(
      new CustomEvent('jsll:annotations-sync', {
        detail: {
          sessionId: 'sess_sync',
          source: 'timeline',
          annotations: [annFromTimeline],
        },
      }),
    );
    mounted.flush();

    expect(onDraftChange).toHaveBeenCalledTimes(1);
    expect(draft).toContain('JSL_ANNOTATIONS_V1');
    expect(findElements(mounted.tree, (el) => el.props['data-testid'] === 'composer-annotations-pill')).toHaveLength(1);
    expect(extractNodeText(mounted.tree)).toContain('1 条批注');
    // Composer 收到 timeline 同步后，绝不再反向广播造成死循环
    expect(
      env.dispatchedEvents.filter(
        (ev) =>
          ev.type === 'jsll:annotations-sync' &&
          (ev.detail as { source?: string }).source === 'composer',
      ),
    ).toHaveLength(0);

    // 3. Composer 删除批注（发出 source: 'composer'）-> Composer 忽略自身回声，TimelineList 收到并清除高亮
    const pillBtn = findElements(
      mounted.tree,
      (el) => el.type === 'button' && el.props['data-testid'] === 'composer-annotations-pill',
    )[0]!;
    (pillBtn.props.onClick as () => void)();
    mounted.flush();

    const deleteAnnBtn = findElements(
      mounted.tree,
      (el) => el.type === 'button' && el.props['aria-label'] === '删除批注 #1',
    )[0];
    expect(deleteAnnBtn).toBeDefined();

    env.dispatchedEvents.length = 0;
    onDraftChange.mockClear();
    (deleteAnnBtn!.props.onClick as () => void)();
    mounted.flush();

    // Composer 仅在删除时调用一次 onDraftChange('')，绝不会因自身广播再触发二次更新
    expect(onDraftChange).toHaveBeenCalledTimes(1);
    expect(draft).toBe('');
    expect(
      env.dispatchedEvents.filter(
        (ev) =>
          ev.type === 'jsll:annotations-sync' &&
          (ev.detail as { source?: string }).source === 'composer',
      ),
    ).toHaveLength(1);
    expect(findElements(mounted.tree, (el) => el.props['data-annotation-id'] === 'ann_tl_1')).toHaveLength(0);
  });
});

describe('Plan 18 U04: 选区偏移计算过滤非正文、多叶跨 Markdown 高亮与无嵌套交互元素', () => {
  it('computeSelectionOffsetsInElement 跳过 [data-annotation-badge] 与 [data-annotation-ignore="true"] 并精确对齐偏移', () => {
    const origDocument = (globalThis as { document?: unknown }).document;
    const origNodeFilter = (globalThis as { NodeFilter?: unknown }).NodeFilter;
    const origElement = (globalThis as { Element?: unknown }).Element;

    interface FakeDomNode {
      nodeType: number;
      nodeValue?: string;
      parentElement: FakeDomEl | null;
      childNodes: FakeDomNode[];
      contains: (target: unknown) => boolean;
    }

    class FakeDomEl implements FakeDomNode {
      nodeType = 1;
      parentElement: FakeDomEl | null = null;
      childNodes: FakeDomNode[] = [];
      attrs: Record<string, string>;
      constructor(attrs: Record<string, string> = {}) {
        this.attrs = attrs;
      }
      append<T extends FakeDomNode>(child: T): T {
        child.parentElement = this;
        this.childNodes.push(child);
        return child;
      }
      contains(target: unknown): boolean {
        if (target === this) return true;
        return this.childNodes.some((c) => c.contains(target));
      }
      closest(selector: string): FakeDomEl | null {
        const parts = selector.split(',').map((s) => s.trim());
        const matches = (el: FakeDomEl) =>
          parts.some((p) => {
            if (p === '[data-annotation-badge]') return 'data-annotation-badge' in el.attrs;
            if (p === '[data-annotation-ignore="true"]') {
              return el.attrs['data-annotation-ignore'] === 'true';
            }
            return false;
          });
        if (matches(this)) return this;
        let cur: FakeDomEl | null = this.parentElement;
        while (cur) {
          if (matches(cur)) return cur;
          cur = cur.parentElement;
        }
        return null;
      }
    }

    class FakeTextNode implements FakeDomNode {
      nodeType = 3;
      nodeValue: string;
      parentElement: FakeDomEl | null = null;
      childNodes: FakeDomNode[] = [];
      constructor(text: string) {
        this.nodeValue = text;
      }
      contains(target: unknown): boolean {
        return target === this;
      }
    }

    const NodeFilterStub = {
      SHOW_TEXT: 4,
      FILTER_ACCEPT: 1,
      FILTER_REJECT: 2,
    };

    try {
      (globalThis as { Element?: unknown }).Element = FakeDomEl;
      (globalThis as { NodeFilter?: unknown }).NodeFilter = NodeFilterStub;
      (globalThis as { document?: unknown }).document = {
        createTreeWalker: (
          root: FakeDomEl,
          _whatToShow: number,
          filter: { acceptNode: (n: FakeDomNode) => number },
        ) => {
          const accepted: FakeDomNode[] = [];
          const walk = (n: FakeDomNode) => {
            if (n.nodeType === 3) {
              if (filter.acceptNode(n) === NodeFilterStub.FILTER_ACCEPT) {
                accepted.push(n);
              }
              return;
            }
            for (const c of n.childNodes) walk(c);
          };
          walk(root);
          let idx = 0;
          return {
            nextNode: () => (idx < accepted.length ? accepted[idx++]! : null),
          };
        },
      };

      const root = new FakeDomEl({ 'data-message-selectable': 'true' });
      const p1 = root.append(new FakeDomEl());
      const tLead = p1.append(new FakeTextNode('  前缀 '));
      const strong = p1.append(new FakeDomEl());
      strong.append(new FakeTextNode('加粗'));
      const badge = p1.append(new FakeDomEl({ 'data-annotation-badge': '1' }));
      badge.append(new FakeTextNode('1'));
      p1.append(new FakeTextNode(' 中段 '));

      // 代码块头部工具条（标记 ignore）
      const codeHeader = root.append(new FakeDomEl({ 'data-annotation-ignore': 'true' }));
      codeHeader.append(new FakeTextNode('ts 复制代码'));

      const pre = root.append(new FakeDomEl());
      const tCode = pre.append(new FakeTextNode('const x = 1;'));
      const tTail = root.append(new FakeTextNode(' 尾注  '));

      // 正文有效字符流为: "  前缀 加粗 中段 const x = 1; 尾注  "
      // 从 "前缀" 起始 (offset 2) 到 "const x" 末尾 (offset 7)
      const rangeOffsets = computeSelectionOffsetsInElement(root as unknown as Element, {
        startContainer: tLead as unknown as Node,
        startOffset: 2,
        endContainer: tCode as unknown as Node,
        endOffset: 7,
      });
      const expectedStream = '  前缀 加粗 中段 const x = 1; 尾注  ';
      expect(rangeOffsets).toEqual({ startOffset: 2, endOffset: 18 });
      expect(expectedStream.slice(rangeOffsets!.startOffset, rangeOffsets!.endOffset)).toBe(
        '前缀 加粗 中段 const x',
      );

      // 仅选中尾注末尾（验证 trim 掉尾部空格）
      const tailOffsets = computeSelectionOffsetsInElement(root as unknown as Element, {
        startContainer: tTail as unknown as Node,
        startOffset: 0,
        endContainer: tTail as unknown as Node,
        endOffset: tTail.nodeValue.length,
      });
      expect(tailOffsets).not.toBeNull();
      expect(expectedStream.slice(tailOffsets!.startOffset, tailOffsets!.endOffset)).toBe('尾注');

      // Element 边界选区（从 strong 子节点到 pre）
      const elBoundaryOffsets = computeSelectionOffsetsInElement(root as unknown as Element, {
        startContainer: p1 as unknown as Node,
        startOffset: 1,
        endContainer: root as unknown as Node,
        endOffset: 3,
      });
      expect(elBoundaryOffsets).not.toBeNull();
      expect(
        expectedStream.slice(elBoundaryOffsets!.startOffset, elBoundaryOffsets!.endOffset),
      ).toBe('加粗 中段 const x = 1;');
    } finally {
      (globalThis as { document?: unknown }).document = origDocument;
      (globalThis as { NodeFilter?: unknown }).NodeFilter = origNodeFilter;
      (globalThis as { Element?: unknown }).Element = origElement;
    }
  });

  it('SafeTextRenderer 跨 <a> 与 file:line <button> 批注绝不嵌套交互元素，且历史无偏移仅匹配一次', () => {
    const text = '查看 [官网链接](https://example.com) 以及 src/app.ts:42 中的实现；相同片段，相同片段';
    // 流文本偏移计算:
    // "查看 "(0..3) + "官网链接"(3..7) + " 以及 "(7..11) + "src/app.ts:42"(11..24) + " 中的实现；相同片段，相同片段"(24..40)
    const treeEl = (
      <SafeTextRenderer
        text={text}
        onOpenWorkspaceFile={vi.fn()}
        onAnnotationClick={vi.fn()}
        annotations={[
          {
            id: 'ann_link',
            index: 1,
            messageId: 'm1',
            excerpt: '官网链接',
            comment: '检查外链',
            startOffset: 3,
            endOffset: 7,
          },
          {
            id: 'ann_fileref',
            index: 2,
            messageId: 'm1',
            excerpt: 'src/app.ts:42',
            comment: '核对行号',
            startOffset: 11,
            endOffset: 24,
          },
          {
            id: 'ann_legacy',
            index: 3,
            messageId: 'm1',
            excerpt: '相同片段',
            comment: '历史批注至多一次',
          },
        ]}
      />
    );

    const html = textOf(renderToString(treeEl));

    // <a> 内高亮，但 badge #1 必须紧跟在 </a> 之后，绝不能嵌套在 <a> 内部
    expect(html).toMatch(/<a [^>]*><mark data-annotation-id="ann_link"[^>]*>官网链接<\/mark><\/a><button[^>]*data-annotation-badge="1"/);
    // file:line <button> 内高亮，但 badge #2 必须紧跟在 </button> 之后，绝不能形成 <button><button>
    expect(html).toMatch(/<button [^>]*title="在工作台打开 src\/app\.ts:42"[^>]*>(?:<svg[\s\S]*?<\/svg>)?<span[^>]*><mark data-annotation-id="ann_fileref"[^>]*>src\/app\.ts:42<\/mark><\/span><\/button><button[^>]*data-annotation-badge="2"/);
    // 历史无偏移批注只匹配一次
    expect(html.match(/data-annotation-id="ann_legacy"/g) ?? []).toHaveLength(1);
    expect(html.match(/data-annotation-badge="3"/g) ?? []).toHaveLength(1);

    // 递归检查渲染出的 React 元素树（不靠正则猜）：确认零 button 出现在 <a> 或 <button> 子树下
    const mounted = mountReactTree(treeEl);
    activeUnmounts.push(() => mounted.unmount());
    const interactiveParents = findElements(
      mounted.tree,
      (el) => el.type === 'a' || el.type === 'button',
    );
    for (const parent of interactiveParents) {
      const nestedInteractive = findElements(
        parent.props.children as React.ReactNode,
        (child) => child.type === 'button' || child.type === 'a',
      );
      expect(nestedInteractive).toHaveLength(0);
    }
  });
});

describe('Plan 18 U05: AttachmentPreview 三层渲染/Office/媒体/外开失败提示与非图片可点预览', () => {
  it('AttachmentPreview 完整覆盖 PDF iframe+文本切换、Office IPC、音视频 IPC 及系统默认打开失败横幅', async () => {
    const readMediaMock = vi.fn(async ({ targetPath }: { targetPath: string }) => {
      if (targetPath.endsWith('.pdf')) {
        return {
          path: targetPath,
          kind: 'pdf' as const,
          mimeType: 'application/pdf',
          sizeBytes: 4096,
          dataUrl: null,
          mediaUrl: 'jiushililu-media://file/pdf-doc',
        };
      }
      if (targetPath.endsWith('.mp3')) {
        return {
          path: targetPath,
          kind: 'audio' as const,
          mimeType: 'audio/mpeg',
          sizeBytes: 8192,
          dataUrl: null,
          mediaUrl: 'jiushililu-media://file/audio-1',
        };
      }
      return {
        path: targetPath,
        kind: 'video' as const,
        mimeType: 'video/mp4',
        sizeBytes: 16384,
        dataUrl: null,
        mediaUrl: 'jiushililu-media://file/video-1',
      };
    });

    const previewOfficeMock = vi.fn(async () => ({
      format: 'docx' as const,
      truncated: true,
      readOnlyNotice: '',
      docx: {
        blocks: [
          { kind: 'heading' as const, level: 1, text: '项目周报' },
          { kind: 'paragraph' as const, text: '核心指标全部达标' },
        ],
      },
    }));

    const openExternalMock = vi.fn(async () => {
      throw new Error('沙箱拒绝打开该外部路径');
    });

    const env = new FakeBrowserEnv({
      workbenchReadMediaPreview: readMediaMock,
      workbenchPreviewOffice: previewOfficeMock,
      workbenchOpenExternalPath: openExternalMock,
    });
    browserFixture.activeEnv = env;

    // 1. PDF: 默认渲染 tier-1 iframe，点「提取文本」切到 tier-2 正文
    const pdfMount = mountReactTree(
      <AttachmentPreview
        onClose={vi.fn()}
        label="规范.pdf 预览"
        sessionId="sess_u05"
        fileName="规范.pdf"
        filePath="docs/规范.pdf"
        textContent="PDF 提取出的纯文本内容"
      />,
    );
    activeUnmounts.push(() => pdfMount.unmount());
    await pdfMount.settle(env);

    expect(readMediaMock).toHaveBeenCalledWith({
      sessionId: 'sess_u05',
      targetPath: 'docs/规范.pdf',
    });
    expect(findElements(pdfMount.tree, (el) => el.props['data-preview-tier'] === 'tier-1')).toHaveLength(1);
    const iframe = findElements(pdfMount.tree, (el) => el.type === 'iframe')[0];
    expect(iframe).toBeDefined();
    expect(iframe!.props.src).toBe('jiushililu-media://file/pdf-doc');

    const toggleBtn = findElements(
      pdfMount.tree,
      (el) => el.type === 'button' && extractNodeText(el) === '提取文本',
    )[0];
    expect(toggleBtn).toBeDefined();
    (toggleBtn!.props.onClick as () => void)();
    pdfMount.flush();

    expect(findElements(pdfMount.tree, (el) => el.props['data-preview-tier'] === 'tier-2')).toHaveLength(1);
    expect(extractNodeText(pdfMount.tree)).toContain('PDF 提取出的纯文本内容');
    expect(extractNodeText(pdfMount.tree)).toContain('PDF 视图');

    // 2. Office IPC 预览
    const officeMount = mountReactTree(
      <AttachmentPreview
        onClose={vi.fn()}
        label="周报.docx 预览"
        sessionId="sess_u05"
        fileName="周报.docx"
        filePath="docs/周报.docx"
      />,
    );
    activeUnmounts.push(() => officeMount.unmount());
    await officeMount.settle(env);

    expect(previewOfficeMock).toHaveBeenCalledWith({
      sessionId: 'sess_u05',
      targetPath: 'docs/周报.docx',
    });
    expect(findElements(officeMount.tree, (el) => el.props['data-preview-tier'] === 'tier-2')).toHaveLength(1);
    expect(extractNodeText(officeMount.tree)).toContain('# 项目周报');
    expect(extractNodeText(officeMount.tree)).toContain('核心指标全部达标');
    expect(extractNodeText(officeMount.tree)).toContain('预览仅显示部分内容');

    // 3. 媒体 IPC 预览（音频 + 视频）
    const audioMount = mountReactTree(
      <AttachmentPreview
        onClose={vi.fn()}
        label="语音.mp3 预览"
        sessionId="sess_u05"
        fileName="语音.mp3"
        filePath="media/语音.mp3"
      />,
    );
    activeUnmounts.push(() => audioMount.unmount());
    await audioMount.settle(env);
    const audioEl = findElements(audioMount.tree, (el) => el.type === 'audio')[0];
    expect(audioEl?.props.src).toBe('jiushililu-media://file/audio-1');

    const videoMount = mountReactTree(
      <AttachmentPreview
        onClose={vi.fn()}
        label="演示.mp4 预览"
        sessionId="sess_u05"
        fileName="演示.mp4"
        filePath="media/演示.mp4"
      />,
    );
    activeUnmounts.push(() => videoMount.unmount());
    await videoMount.settle(env);
    const videoEl = findElements(videoMount.tree, (el) => el.type === 'video')[0];
    expect(videoEl?.props.src).toBe('jiushililu-media://file/video-1');

    // 4. 归档 Tier 3 + 系统默认打开失败横幅实显
    const archiveMount = mountReactTree(
      <AttachmentPreview
        onClose={vi.fn()}
        label="归档.zip 预览"
        sessionId="sess_u05"
        fileName="归档.zip"
        filePath="dist/归档.zip"
        isArchive
      />,
    );
    activeUnmounts.push(() => archiveMount.unmount());
    await archiveMount.settle(env);

    expect(findElements(archiveMount.tree, (el) => el.props['data-preview-tier'] === 'tier-3')).toHaveLength(1);
    const openExternalBtn = findElements(
      archiveMount.tree,
      (el) => el.type === 'button' && extractNodeText(el).includes('系统默认打开'),
    )[0];
    expect(openExternalBtn).toBeDefined();
    (openExternalBtn!.props.onClick as () => void)();
    await archiveMount.settle(env);

    expect(openExternalMock).toHaveBeenCalledWith({
      sessionId: 'sess_u05',
      targetPath: 'dist/归档.zip',
    });
    expect(extractNodeText(archiveMount.tree)).toContain('沙箱拒绝打开该外部路径');
  });

  it('ComposerAttachments 与 TimelineList 中的非图片附件均可真实点击并挂载 AttachmentPreview', async () => {
    const env = new FakeBrowserEnv({
      workbenchOpenExternalPath: vi.fn(async () => {
        throw new Error('工作区外路径被拦截');
      }),
    });
    browserFixture.activeEnv = env;

    const composerZip: ComposerAttachment = {
      localId: 'c_zip',
      path: 'F:/repo/bundle.zip',
      name: 'bundle.zip',
      kind: 'text',
      state: 'ok',
      attachment: {
        id: 'att_zip',
        kind: 'text',
        path: 'F:/repo/bundle.zip',
        name: 'bundle.zip',
        sha256: 'hash_zip',
        sizeBytes: 2048,
        mimeType: 'application/zip',
        createdAt: '2026-11-26T00:00:00.000Z',
      },
      previewDataUrl: null,
      message: null,
    };

    const caMount = mountReactTree(
      <ComposerAttachments items={[composerZip]} onRemove={vi.fn()} sessionId="sess_click" onOpenWorkspaceFile={vi.fn()} />,
    );
    activeUnmounts.push(() => caMount.unmount());
    await caMount.settle(env);

    expect(findElements(caMount.tree, (el) => el.props['data-preview-tier'] === 'tier-3')).toHaveLength(0);
    const caPreviewBtn = findElements(
      caMount.tree,
      (el) => el.type === 'button' && el.props['aria-label'] === '预览 bundle.zip',
    )[0];
    expect(caPreviewBtn).toBeDefined();
    (caPreviewBtn!.props.onClick as () => void)();
    await caMount.settle(env);

    expect(findElements(caMount.tree, (el) => el.props['data-preview-tier'] === 'tier-3')).toHaveLength(1);
    expect(extractNodeText(caMount.tree)).toContain('在工作台查看文件列表');

    const caExtBtn = findElements(
      caMount.tree,
      (el) => el.type === 'button' && extractNodeText(el).includes('系统默认打开'),
    )[0];
    expect(caExtBtn).toBeDefined();
    (caExtBtn!.props.onClick as () => void)();
    await caMount.settle(env);
    expect(extractNodeText(caMount.tree)).toContain('工作区外路径被拦截');

    // TimelineList 非图片附件点击预览
    const pdfAtt: MessageAttachment = {
      id: 'tl_pdf',
      kind: 'pdf',
      path: 'docs/manual.pdf',
      name: 'manual.pdf',
      sha256: 'hash_pdf',
      sizeBytes: 4096,
      mimeType: 'application/pdf',
      previewText: '手册第一章内容',
      createdAt: '2026-11-26T00:00:00.000Z',
    };
    const tlMount = mountReactTree(
      <TimelineList
        sessionId="sess_click"
        turns={[makeTurn('t_att', 'sess_click')]}
        messages={[
          makeMessage({
            id: 'm_user_att',
            sessionId: 'sess_click',
            turnId: 't_att',
            role: 'user',
            content: '请阅读附件',
            attachments: [pdfAtt],
          }),
        ]}
        fileChanges={[]}
        approvalAudits={[]}
        onOpenFileDiff={vi.fn()}
      />,
    );
    activeUnmounts.push(() => tlMount.unmount());
    await tlMount.settle(env);

    const tlPreviewBtn = findElements(
      tlMount.tree,
      (el) => el.type === 'button' && el.props['aria-label'] === '预览 manual.pdf',
    )[0];
    expect(tlPreviewBtn).toBeDefined();
    (tlPreviewBtn!.props.onClick as () => void)();
    await tlMount.settle(env);

    expect(findElements(tlMount.tree, (el) => el.props['data-preview-tier'] === 'tier-2')).toHaveLength(1);
    expect(extractNodeText(tlMount.tree)).toContain('手册第一章内容');
  });
});

describe('Plan 18 U09 & U10: PickerGridBody 分页/标签搜索与 Composer 语义标签互斥集成', () => {
  it('PickerGridBody 游标分页加载更多、后端标签搜索渲染，并与 Composer 严格互斥及渲染语义标签', async () => {
    const stickerItemsPage1 = [
      {
        id: 'st_1',
        label: '抱拳',
        previewDataUrl: 'data:image/png;base64,AA==',
        filePath: 'F:/repo/stickers/fist.png',
        fileName: 'fist.png',
        mimeType: 'image/png',
        insertMode: 'attach',
        tags: ['礼貌'],
        aiTags: ['salute'],
        insertPayload: {
          type: 'attach',
          filePath: 'F:/repo/stickers/fist.png',
          fileName: 'fist.png',
          mimeType: 'image/png',
          label: '抱拳',
          tags: ['礼貌'],
          aiTags: ['salute'],
        },
      },
    ];
    const stickerItemsPage2 = [
      {
        id: 'st_2',
        label: '比心',
        previewDataUrl: 'data:image/png;base64,BB==',
        filePath: 'F:/repo/stickers/heart.png',
        fileName: 'heart.png',
        mimeType: 'image/png',
        insertMode: 'attach',
        tags: ['喜欢'],
        aiTags: ['heart'],
        insertPayload: {
          type: 'attach',
          filePath: 'F:/repo/stickers/heart.png',
          fileName: 'heart.png',
          mimeType: 'image/png',
          label: '比心',
          tags: ['喜欢'],
          aiTags: ['heart'],
        },
      },
    ];
    const searchTagHit = [
      {
        id: 'st_27',
        label: '微笑小猫',
        previewDataUrl: 'data:image/png;base64,CC==',
        filePath: 'F:/repo/stickers/cat.png',
        fileName: 'cat.png',
        mimeType: 'image/png',
        insertMode: 'attach',
        tags: ['萌宠'],
        aiTags: ['隐藏视觉标签'],
        insertPayload: {
          type: 'attach',
          filePath: 'F:/repo/stickers/cat.png',
          fileName: 'cat.png',
          mimeType: 'image/png',
          label: '微笑小猫',
          tags: ['萌宠'],
          aiTags: ['隐藏视觉标签'],
        },
      },
    ];

    const invokePlugin = vi.fn(async ({ args }: { args?: { query?: string; cursor?: number } }) => {
      if (args?.query === '隐藏视觉标签') {
        return {
          configured: true,
          hasMore: false,
          nextCursor: null,
          totalCount: 1,
          insertMode: 'attach',
          items: searchTagHit,
        };
      }
      if ((args?.cursor ?? 0) === 0) {
        return {
          configured: true,
          hasMore: true,
          nextCursor: 24,
          totalCount: 2,
          insertMode: 'attach',
          items: stickerItemsPage1,
        };
      }
      return {
        configured: true,
        hasMore: false,
        nextCursor: null,
        totalCount: 2,
        insertMode: 'attach',
        items: stickerItemsPage2,
      };
    });

    const inspectAttachment = vi.fn(async ({ path }: { path: string }) => ({
      state: 'ok' as const,
      attachment: {
        id: `att_${path}`,
        kind: 'image' as const,
        path,
        name: path.split('/').pop() ?? 'sticker.png',
        sha256: 'hash_st',
        sizeBytes: 128,
        mimeType: 'image/png',
        createdAt: '2026-11-26T00:00:00.000Z',
      },
      message: null,
      imageDataUrl: null,
    }));

    const env = new FakeBrowserEnv({
      invokePlugin,
      inspectAttachment,
      savePastedImage: vi.fn(async () => ({ path: 'F:/repo/.tmp/sticker-pasted.png', error: null })),
    });
    browserFixture.activeEnv = env;

    const stickerPlugin: PluginSummary = {
      manifest: {
        schemaVersion: 1,
        id: 'sticker-pack',
        name: '表情包',
        version: '1.0.0',
        kind: 'bundle',
        description: '表情插件',
        uiSlots: [
          {
            slot: 'composer.toolbar',
            id: 'sticker-picker',
            title: '表情包',
            uiKind: 'picker-grid',
            invokeMethod: 'listStickers',
            icon: 'smile',
          },
          {
            slot: 'workbench.tab',
            id: 'sticker-tab',
            title: '表情网格',
            uiKind: 'picker-grid',
            invokeMethod: 'listStickers',
          },
        ],
      },
      dir: 'F:/plugins/sticker-pack',
      enabled: true,
      loadError: null,
      scope: 'global',
      trustState: 'not-required',
    };

    // A. 在 workbench.tab 验证 PickerGridBody 分页追加 + 后端标签搜索渲染 + markdown/attach 互斥插入
    const insertedPayloads: unknown[] = [];
    const gridMount = mountReactTree(
      <PluginSlotRenderer
        plugins={[stickerPlugin]}
        slot="workbench.tab"
        onComposerInsert={(payload) => insertedPayloads.push(payload)}
      />,
    );
    activeUnmounts.push(() => gridMount.unmount());
    await gridMount.settle(env);

    expect(extractNodeText(gridMount.tree)).toContain('抱拳');
    const loadMoreBtn = findElements(
      gridMount.tree,
      (el) => el.props['data-testid'] === 'picker-grid-load-more',
    )[0];
    expect(loadMoreBtn).toBeDefined();
    expect(extractNodeText(loadMoreBtn!)).toContain('加载更多（已显示 1 / 2）');

    // 点击加载更多 -> 携带 cursor=24 追加下一页
    (loadMoreBtn!.props.onClick as () => void)();
    await gridMount.settle(env);
    expect(extractNodeText(gridMount.tree)).toContain('抱拳');
    expect(extractNodeText(gridMount.tree)).toContain('比心');
    expect(findElements(gridMount.tree, (el) => el.props['data-testid'] === 'picker-grid-load-more')).toHaveLength(0);

    // 后端标签搜索（label 中不包含「隐藏视觉标签」，纯靠后端 tags/aiTags 命中渲染）
    const searchInput = findElements(
      gridMount.tree,
      (el) => el.type === 'input' && el.props.type === 'search',
    )[0];
    expect(searchInput).toBeDefined();
    (searchInput!.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: '隐藏视觉标签' },
    });
    await gridMount.settle(env);

    expect(extractNodeText(gridMount.tree)).toContain('微笑小猫');
    const catBtn = findElements(
      gridMount.tree,
      (el) => el.type === 'button' && el.props.title === '微笑小猫',
    )[0];
    expect(catBtn).toBeDefined();
    (catBtn!.props.onClick as () => void)();
    expect(insertedPayloads[0]).toEqual({
      mode: 'attach',
      imageDataUrl: 'data:image/png;base64,CC==',
      filePath: 'F:/repo/stickers/cat.png',
      fileName: 'cat.png',
      mimeType: 'image/png',
      label: '微笑小猫',
      tags: ['萌宠'],
      aiTags: ['隐藏视觉标签'],
    });
    expect('text' in (insertedPayloads[0] as Record<string, unknown>)).toBe(false);

    // B. 在 Composer 内点击工具栏表情按钮打开 Popover，触发 attach 模式（只加附件+semanticTags、不填正文）
    let draft = '';
    const onDraftChange = vi.fn((next: string) => {
      draft = next;
    });
    const composerMount = mountReactTree(
      <Composer
        sessionId="sess_u10"
        workspaceRoot="F:/repo"
        draft={draft}
        onDraftChange={onDraftChange}
        onSend={vi.fn()}
        onSendAttachments={vi.fn()}
        permissionMode="ask"
        onPermissionModeChange={vi.fn()}
        providers={[]}
        modelMetadata={[]}
        selectedProviderId={null}
        selectedModelId={null}
        onSelectModel={vi.fn()}
        reasoningEffort={null}
        onReasoningEffortChange={vi.fn()}
        reasoningSliderEffect="stars"
        reducedMotion={false}
        onOpenProviderSettings={vi.fn()}
        plugins={[stickerPlugin]}
      />,
    );
    activeUnmounts.push(() => composerMount.unmount());
    await composerMount.settle(env);

    const stickerTrigger = findElements(
      composerMount.tree,
      (el) => el.type === 'button' && el.props['aria-label'] === '表情包',
    )[0];
    expect(stickerTrigger).toBeDefined();
    (stickerTrigger!.props.onClick as () => void)();
    await composerMount.settle(env);

    const popoverSearch = findElements(
      composerMount.tree,
      (el) => el.type === 'input' && el.props.type === 'search',
    )[0];
    expect(popoverSearch).toBeDefined();
    (popoverSearch!.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: '隐藏视觉标签' },
    });
    await composerMount.settle(env);

    const stickerCard = findElements(
      composerMount.tree,
      (el) => el.type === 'button' && el.props.title === '微笑小猫',
    )[0];
    expect(stickerCard).toBeDefined();
    (stickerCard!.props.onClick as () => void)();
    await composerMount.settle(env);

    expect(onDraftChange).not.toHaveBeenCalled();
    const tagEls = findElements(
      composerMount.tree,
      (el) => el.props['data-testid'] === 'composer-attachment-semantic-tags',
    );
    expect(tagEls).toHaveLength(1);
    expect(extractNodeText(tagEls[0]!)).toContain('语义：微笑小猫 · 萌宠 · 隐藏视觉标签');

    // 切为 markdown 模式返回后再次点选同一贴纸 -> 只写正文，不新增第二个附件
    invokePlugin.mockResolvedValueOnce({
      configured: true,
      hasMore: false,
      nextCursor: null,
      totalCount: 1,
      insertMode: 'markdown',
      items: [
        {
          id: 'st_27_md',
          label: '微笑小猫文本版',
          insertMode: 'markdown',
          insertText: '![微笑小猫](jsll-sticker://pack/st_27)',
          insertPayload: {
            type: 'markdown',
            text: '![微笑小猫](jsll-sticker://pack/st_27)',
          },
        },
      ],
    } as never);
    (stickerTrigger!.props.onClick as () => void)();
    await composerMount.settle(env);
    const mdSearch = findElements(
      composerMount.tree,
      (el) => el.type === 'input' && el.props.type === 'search',
    )[0]!;
    (mdSearch.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: '文本模式查询' },
    });
    await composerMount.settle(env);
    const mdCard = findElements(
      composerMount.tree,
      (el) => el.type === 'button' && el.props.title === '微笑小猫文本版',
    )[0];
    expect(mdCard).toBeDefined();
    (mdCard!.props.onClick as () => void)();
    await composerMount.settle(env);

    expect(draft).toBe('![微笑小猫](jsll-sticker://pack/st_27)');
    expect(
      findElements(composerMount.tree, (el) => el.props['data-testid'] === 'composer-attachment-semantic-tags'),
    ).toHaveLength(1);
  });
});
