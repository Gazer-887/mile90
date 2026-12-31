import actionSource from '../../src/renderer/src/hooks/useConversationActions.ts?raw';
import dialogSource from '../../src/renderer/src/components/common/AppDialogs.tsx?raw';
import React from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { Message, Turn } from '@shared/contracts';
import type { UsageStatsOverview } from '@shared/desktop';
import type { PluginSummary } from '@shared/plugin';
import {
  encodeComposerDraft,
  encodeQuoteChip,
  packMessageForSend,
  type AnnotationChipItem,
  type TopLongTextItem,
} from '@shared/composer-chips';
import { parseMarkdownBlocks } from '../../src/renderer/src/components/common/markdown-parse';
import { SafeTextRenderer } from '../../src/renderer/src/components/common/SafeTextRenderer';
import { PluginSlotRenderer } from '../../src/renderer/src/components/plugins/PluginSlotRenderer';
import { resolveAttachmentPreviewTier } from '../../src/renderer/src/components/chat/AttachmentPreview';
import attachmentPreviewSrc from '../../src/renderer/src/components/chat/AttachmentPreview.tsx?raw';
import { ComposerAttachments } from '../../src/renderer/src/components/chat/ComposerAttachments';
import composerAttachmentsSrc from '../../src/renderer/src/components/chat/ComposerAttachments.tsx?raw';
import type { ComposerAttachment } from '../../src/renderer/src/components/chat/composer-model';
import {
  buildInlineEditorSchema,
  inlineMarkdownSerializer,
  parseInlineMarkdownDoc,
} from '../../src/renderer/src/components/chat/inline-markdown-editor';
import { Composer } from '../../src/renderer/src/components/chat/Composer';
import composerSrc from '../../src/renderer/src/components/chat/Composer.tsx?raw';
import { TimelineList } from '../../src/renderer/src/components/chat/TimelineList';
import timelineListSrc from '../../src/renderer/src/components/chat/TimelineList.tsx?raw';
import appSrc from '../../src/renderer/src/App.tsx?raw';
import {
  clearPendingEditorReveal,
  consumePendingEditorReveal,
  normalizeRevealPath,
  peekPendingEditorReveal,
  revealPathsMatch,
  setPendingEditorReveal,
} from '../../src/renderer/src/components/workbench/editor-reveal-store';
import { resolveWorkbenchTabIcon } from '../../src/renderer/src/components/workbench/tab-meta';
import { UsageStatsPane } from '../../src/renderer/src/components/settings/UsageStatsPane';
import usageStatsPaneSrc from '../../src/renderer/src/components/settings/usage/LegacyUsageStatsView.tsx?raw';

const textOf = (html: string): string => html.replace(/<!-- -->/g, '');

function makeStickerPlugin(): PluginSummary {
  return {
    manifest: {
      schemaVersion: 1,
      id: 'sticker-pack',
      name: '表情包',
      version: '1.0.0',
      kind: 'bundle',
      description: '内置表情包插件',
      uiSlots: [
        {
          slot: 'composer.toolbar',
          id: 'sticker-picker',
          title: '表情包',
          uiKind: 'picker-grid',
          icon: 'smile',
          description: '插入表情包贴纸',
        },
      ],
    },
    dir: '/tmp/plugins/sticker-pack',
    enabled: true,
    loadError: null,
    scope: 'global',
    trustState: 'not-required',
  };
}

describe('Plan 18 #1: 表情包工具栏按钮与紧凑图标渲染', () => {
  it('PluginSlotRenderer 在 composer.toolbar 渲染纯图标按钮且不显示文字标签', () => {
    const html = textOf(
      renderToString(
        <PluginSlotRenderer
          plugins={[makeStickerPlugin()]}
          slot="composer.toolbar"
          compactIconOnly
        />,
      ),
    );
    expect(html).toContain('aria-label="表情包"');
    expect(html).toContain('title="插入表情包贴纸"');
    expect(html).toContain('<svg');
    // 纯图标按钮：不应把「表情包」作为可见文本节点渲染出来
    expect(html).not.toContain('>表情包<');
  });

  it('Composer 将 composer.toolbar 放在左侧工具栏（权限模式选择器右侧）而非右侧模型区', () => {
    const leftIdx = composerSrc.indexOf("t('chat.composerCurrentPermission')");
    const slotIdx = composerSrc.indexOf('slot="composer.toolbar"');
    const modelPickerIdx = composerSrc.indexOf('<ModelPicker');
    expect(leftIdx).toBeGreaterThan(-1);
    expect(slotIdx).toBeGreaterThan(leftIdx);
    expect(modelPickerIdx).toBeGreaterThan(slotIdx);
  });
});

describe('Plan 18 #7: 行内引用胶囊、两层输入台、编号批注与三层附件预览', () => {
  it('inline-markdown-editor 支持 quote_chip 原子节点往返序列化并保留 @ / 与 long_text_chip', () => {
    const schema = buildInlineEditorSchema();
    expect(schema.nodes.quote_chip).toBeDefined();

    const quoteToken = encodeQuoteChip({
      id: 'q1',
      sourceMessageId: 'msg_1',
      excerpt: '这是一段被引用追问的助手回复内容',
    });
    const raw = `请解释 ${quoteToken} 并检查 @coder /plan`;
    const doc = parseInlineMarkdownDoc(raw, schema);
    let foundQuote = false;
    doc.descendants((node) => {
      if (node.type.name === 'quote_chip') {
        foundQuote = true;
        expect(node.attrs.sourceMessageId).toBe('msg_1');
        expect(node.attrs.excerpt).toBe('这是一段被引用追问的助手回复内容');
      }
    });
    expect(foundQuote).toBe(true);

    const serialized = inlineMarkdownSerializer.serialize(doc);
    expect(serialized).toContain('JSL_QUOTE_V1:');
    expect(serialized).toContain('@coder');
    expect(serialized).toContain('/plan');
  });

  it('Composer 两层结构在上栏渲染长文本胶囊与「N 条批注」胶囊，下栏不泄漏原始标记', () => {
    const annotations: AnnotationChipItem[] = [
      {
        id: 'ann_1',
        index: 1,
        messageId: 'm1',
        excerpt: '需要重构的函数',
        comment: '拆成两个小函数',
      },
    ];
    const topLongTexts: TopLongTextItem[] = [
      {
        id: 'lt_1',
        label: '超长日志片段',
        fullText: 'x'.repeat(3200),
        charCount: 3200,
      },
      { id: 'note_mint', label: '便签正文', fullText: '便签正文', charCount: 4, noteColor: 'mint' },
      { id: 'note_legacy', label: '[sky] 旧版便签', fullText: '旧版便签', charCount: 4 },
    ];
    const draft = encodeComposerDraft({
      text: '请按批注处理',
      annotations,
      topLongTexts,
    });

    const html = textOf(
      renderToString(
        <Composer
          draft={draft}
          onDraftChange={vi.fn()}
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
        />,
      ),
    );

    expect(html).toContain('data-composer-tier="top"');
    expect(html).toContain('超长日志片段');
    expect(draft).toContain('"nc":"mint"');
    expect(html).toContain('note-swatch-mint');
    expect(html).toContain('note-swatch-sky');
    expect(html).toContain('便签正文');
    expect(html).toContain('旧版便签');
    expect(html).not.toMatch(/\[(?:mint|sky)\]/u);
    const pill = html.match(/<button\b[^>]*data-testid="composer-annotations-pill"[^>]*>/)?.[0] ?? '';
    const clear = html.match(/<button\b[^>]*data-testid="composer-annotations-clear"[^>]*>/)?.[0] ?? '';
    // Radix Popover Trigger 在 SSR 下注入 aria-haspopup="false"，客户端展开后才是 dialog；
    // 断言「有展开语义」而非写死某一端的具体值（写死会在 SSR 下假红）。
    expect(pill).toMatch(/aria-haspopup="(dialog|false)"/);
    expect(pill).toContain('aria-expanded="false"');
    expect(pill).not.toContain('aria-controls=');
    expect(pill).toContain('hover:bg-[var(--annotation-soft-hover)]');
    expect(clear).toContain('aria-label="清除全部 1 条批注"');
    expect(clear).toContain('title="清除全部批注"');
    // P1 守护：触发器不能强制 setAnnotationsPopoverOpen(true) + 阻止冒泡，
    // 否则第二次点击关不掉列表（Codex 第 34 轮 P1，只在真实点击链暴露）。
    const pillBlock = composerSrc.match(/data-testid="composer-annotations-pill"[\s\S]{0,1200}?<\/button>/)?.[0] ?? '';
    expect(pillBlock).toContain('data-testid="composer-annotations-pill"');
    expect(pillBlock).not.toContain('setAnnotationsPopoverOpen(true)');
    expect(pillBlock).not.toContain('stopPropagation');
    expect(clear).not.toMatch(/aria-(haspopup|expanded|controls)=/);
    const shellStart = html.lastIndexOf('<span', html.indexOf(pill));
    expect(html.slice(shellStart, html.indexOf(pill))).toMatch(
      /<span\b[^>]*border-\[var\(--annotation-border\)\][^>]*bg-\[var\(--annotation-soft\)\][^>]*>$/,
    );
    const pillEnd = html.indexOf('</button>', html.indexOf(pill)) + '</button>'.length;
    expect(html.indexOf(clear)).toBe(pillEnd);
    expect(html).toContain('1 条批注');
    expect(html).not.toContain('JSL_ANNOTATIONS_V1');
    expect(html).not.toContain('JSL_TOP_LONG_V1');

    const packed = packMessageForSend({
      text: '请按批注处理',
      annotations,
      topLongTexts,
    });
    expect(packed).toContain('JSL_ANNOTATIONS_V1');
    expect(packed).toContain('JSL_LONG_TEXT_V1');
    expect(packed).toContain('请按批注处理');
  });

  it('SafeTextRenderer 支持编号批注语义标注底色高亮与上标编号徽章', () => {
    const html = textOf(
      renderToString(
        <SafeTextRenderer
          text="这里有一段需要优化的实现逻辑。"
          annotations={[
            {
              id: 'ann_1',
              index: 1,
              messageId: 'm1',
              excerpt: '需要优化的实现逻辑',
              comment: '建议提取公共方法',
            },
          ]}
          onAnnotationClick={vi.fn()}
        />,
      ),
    );
    const highlight = html.match(/<mark\b[^>]*data-annotation-id="ann_1"[^>]*>需要优化的实现逻辑<\/mark>/)?.[0];
    expect(highlight).toContain('bg-[var(--annotation-soft)]');
    expect(highlight).toMatch(/\bunderline\s/);
    expect(highlight).toContain('decoration-dotted');
    expect(html).toContain('data-annotation-badge="1"');
  });

  it('AttachmentPreview 三层分流准确区分媒体、文本、归档与二进制文件', () => {
    expect(resolveAttachmentPreviewTier({ fileName: 'shot.png', imageSrc: 'data:image/png;base64,AA' })).toBe('image');
    expect(resolveAttachmentPreviewTier({ fileName: 'voice.mp3', mediaSrc: 'jiushililu-media://file/1' })).toBe('audio');
    expect(resolveAttachmentPreviewTier({ fileName: 'demo.mp4', mediaSrc: 'jiushililu-media://file/2' })).toBe('video');
    expect(resolveAttachmentPreviewTier({ fileName: 'notes.md', textContent: '# hi' })).toBe('text');
    expect(resolveAttachmentPreviewTier({ fileName: 'bundle.zip' })).toBe('archive');
    expect(resolveAttachmentPreviewTier({ fileName: 'app.exe', isBinaryOrUnsupported: true })).toBe('binary');
  });
});

describe('Plan 18 #9 & #10: 表情包协议、工作区图片与 file:line 引用渲染', () => {
  it('markdown-parse 解析 jsll-sticker://、工作区图片路径与 file:line 引用（不误伤行内代码）', () => {
    const blocks = parseMarkdownBlocks(
      '看 ![开心](jsll-sticker://kaomoji/happy) 和 ![图表](output/chart.png) 以及 src/foo.ts:42 和 `bar.ts:10`',
    );
    const para = blocks[0]!;
    expect(para.kind).toBe('paragraph');
    if (para.kind === 'paragraph') {
      expect(para.tokens.some((t) => t.kind === 'sticker' && t.pack === 'kaomoji' && t.id === 'happy')).toBe(true);
      expect(para.tokens.some((t) => t.kind === 'image' && t.src === 'output/chart.png')).toBe(true);
      expect(para.tokens.some((t) => t.kind === 'fileRef' && t.filePath === 'src/foo.ts' && t.line === 42)).toBe(true);
      expect(para.tokens.some((t) => t.kind === 'code' && t.text === 'bar.ts:10')).toBe(true);
    }

    const unsafeBlocks = parseMarkdownBlocks('![x](javascript:alert(1))');
    const unsafePara = unsafeBlocks[0]!;
    if (unsafePara.kind === 'paragraph') {
      expect(unsafePara.tokens.some((t) => t.kind === 'image')).toBe(false);
    }
  });

  it('SafeTextRenderer 渲染表情包安全兜底徽章与可点击 file:line 按钮', () => {
    const html = textOf(
      renderToString(
        <SafeTextRenderer
          text="表情 ![开心](jsll-sticker://kaomoji/happy) 见 src/app.ts:18"
          onOpenWorkspaceFile={vi.fn()}
        />,
      ),
    );
    expect(html).toContain('data-sticker-fallback="kaomoji/happy"');
    expect(html).toContain('表情 · 开心');
    expect(html).toContain('<button');
    expect(html).toContain('src/app.ts:18');
  });
});

describe('Plan 18 U02 & U03: 批注双向同步、提交清零与 App 受控真源接线', () => {
  it('Composer 与 TimelineList 均支持受控 annotations 属性渲染并在清空后移除高亮与胶囊', () => {
    const ann: AnnotationChipItem = {
      id: 'ann_ctrl_1',
      index: 1,
      messageId: 'msg_a1',
      excerpt: '重点审查',
      comment: '改为纯函数',
      startOffset: 2,
      endOffset: 6,
    };

    const composerWithAnn = textOf(
      renderToString(
        <Composer
          draft=""
          onDraftChange={vi.fn()}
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
          annotations={[ann]}
          onUpdateAnnotation={vi.fn()}
          onDeleteAnnotation={vi.fn()}
          onClearAnnotations={vi.fn()}
        />,
      ),
    );
    expect(composerWithAnn).toContain('data-testid="composer-annotations-pill"');
    expect(composerWithAnn).toContain('1 条批注');

    const composerCleared = textOf(
      renderToString(
        <Composer
          draft=""
          onDraftChange={vi.fn()}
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
          annotations={[]}
        />,
      ),
    );
    expect(composerCleared).not.toContain('data-testid="composer-annotations-pill"');
    expect(composerCleared).not.toContain('条批注');

    const turn: Turn = {
      id: 'turn_1',
      sessionId: 'sess_ctrl',
      seq: 1,
      status: 'completed',
      providerId: 'openai',
      modelId: 'gpt-4o',
      startedAt: '2026-11-26T00:00:00.000Z',
      endedAt: '2026-11-26T00:00:01.000Z',
      error: null,
    };
    const msg: Message = {
      id: 'msg_a1',
      sessionId: 'sess_ctrl',
      turnId: 'turn_1',
      seq: 1,
      role: 'assistant',
      content: '需要重点审查的实现逻辑在这里。',
      reasoning: null,
      reasoningVisible: false,
      toolCallId: null,
      toolName: null,
      status: 'completed',
      createdAt: '2026-11-26T00:00:00.000Z',
      updatedAt: '2026-11-26T00:00:01.000Z',
    };

    const timelineWithAnn = textOf(
      renderToString(
        <TimelineList
          sessionId="sess_ctrl"
          turns={[turn]}
          messages={[msg]}
          fileChanges={[]}
          approvalAudits={[]}
          onOpenFileDiff={vi.fn()}
          annotations={[ann]}
          onCreateAnnotation={vi.fn()}
          onUpdateAnnotation={vi.fn()}
          onDeleteAnnotation={vi.fn()}
        />,
      ),
    );
    expect(timelineWithAnn).toContain('data-annotation-id="ann_ctrl_1"');
    expect(timelineWithAnn).toContain('data-annotation-badge="1"');

    const timelineCleared = textOf(
      renderToString(
        <TimelineList
          sessionId="sess_ctrl"
          turns={[turn]}
          messages={[msg]}
          fileChanges={[]}
          approvalAudits={[]}
          onOpenFileDiff={vi.fn()}
          annotations={[]}
        />,
      ),
    );
    expect(timelineCleared).not.toContain('data-annotation-id="ann_ctrl_1"');
    expect(timelineCleared).not.toContain('data-annotation-badge="1"');
  });

  it('Composer 与 TimelineList 正确标记 jsll:annotations-sync 来源并忽略自回声，clearForSubmit 提交空串且 App.tsx 受控接线完整', () => {
    // U02：Composer 广播带 source: 'composer' 且忽略自身回声
    expect(composerSrc).toContain("source: 'composer' | 'timeline' = 'composer'");
    expect(composerSrc).toContain("new CustomEvent('jsll:annotations-sync'");
    expect(composerSrc).toContain('detail: { sessionId, annotations: next, source }');
    expect(composerSrc).toContain("if (detail.source === 'composer') return;");

    // U02：clearForSubmit 清空结构化 ref、提交空串并向时间线广播清空
    const clearStart = composerSrc.indexOf('const clearForSubmit = () => {');
    const clearEnd = composerSrc.indexOf('const restoreDraft =', clearStart);
    expect(clearStart).toBeGreaterThan(-1);
    expect(clearEnd).toBeGreaterThan(clearStart);
    const clearBody = composerSrc.slice(clearStart, clearEnd);
    expect(clearBody).toContain("bodyDraftRef.current = '';");
    expect(clearBody).toContain('topLongTextsRef.current = [];');
    expect(clearBody).toContain('annotationsRef.current = [];');
    expect(clearBody).toContain("onDraftChange('');");
    expect(clearBody).toContain('inlineFocusRef.current?.clear();');
    expect(clearBody).toContain('setLocalTopLongTexts([]);');
    expect(clearBody).toContain('setLocalAnnotations([]);');
    expect(clearBody).toContain('setAnnotationsPopoverOpen(false);');
    expect(clearBody).toContain("broadcastAnnotationsSync([], 'composer');");

    // U02/U03：TimelineList 广播带 source: 'timeline'、忽略自回声，且受控模式下切会话不误清外层批注
    expect(timelineListSrc).toContain("detail: { sessionId, annotations: next, source: 'timeline' }");
    expect(timelineListSrc).toContain("if (detail.source === 'timeline') return;");
    expect(timelineListSrc).toContain('if (!annotationsProp) {\n      setLocalAnnotations([]);\n    }');
    expect(timelineListSrc).toContain('onCreateAnnotation({');
    expect(timelineListSrc).toContain('onUpdateAnnotation(editingAnnotation.id, trimmedComment);');
    expect(timelineListSrc).toContain('onDeleteAnnotation(id);');

    // U03：App.tsx 从 activeSessionRawDraft 派生受控批注真源并双向接线给 TimelineList 与 Composer
    expect(actionSource).toContain('decodeComposerDraft(activeSessionRawDraft).annotations');
    expect(appSrc).toContain('annotations={activeSessionAnnotations}');
    expect(appSrc).toContain('onCreateAnnotation={handleCreateActiveAnnotation}');
    expect(appSrc).toContain('onUpdateAnnotation={handleUpdateActiveAnnotation}');
    expect(appSrc).toContain('onDeleteAnnotation={handleDeleteActiveAnnotation}');
    expect(appSrc).toContain('onClearAnnotations={handleClearActiveAnnotations}');
  });
});

describe('Plan 18 U04: SafeTextRenderer 偏移锚定精确高亮、跨 Markdown 与重复去重', () => {
  it('重复短语按 startOffset/endOffset 精确命中第二处且第一处保持未高亮', () => {
    const text = '重复片段 A；重复片段 B';
    const startOffset = text.lastIndexOf('重复片段');
    const endOffset = startOffset + '重复片段'.length;
    expect(startOffset).toBe(7);

    const html = textOf(
      renderToString(
        <SafeTextRenderer
          text={text}
          annotations={[
            {
              id: 'ann_dup_2',
              index: 1,
              messageId: 'm_dup',
              excerpt: '重复片段',
              comment: '仅标第二处',
              startOffset,
              endOffset,
            },
          ]}
          onAnnotationClick={vi.fn()}
        />,
      ),
    );

    expect(html.match(/data-annotation-id="ann_dup_2"/g) ?? []).toHaveLength(1);
    expect(html.match(/data-annotation-badge="1"/g) ?? []).toHaveLength(1);
    expect(html).toContain('重复片段 A；<mark');
    expect(html).toContain('>重复片段</mark><button');
  });

  it('跨 Markdown 语法边界选段在各重叠 token 内分段高亮并在末尾仅输出一次编号徽章', () => {
    const text = '前缀 **加粗** 和 `code` 结束';
    // 渲染文本流为 "前缀 " (0..3) + "加粗" (3..5) + " 和 " (5..8) + "code" (8..12) + " 结束" (12..15)
    const html = textOf(
      renderToString(
        <SafeTextRenderer
          text={text}
          annotations={[
            {
              id: 'ann_cross',
              index: 1,
              messageId: 'm_cross',
              excerpt: '前缀 加粗 和 code',
              comment: '跨加粗与行内代码',
              startOffset: 0,
              endOffset: 12,
            },
          ]}
          onAnnotationClick={vi.fn()}
        />,
      ),
    );

    expect(html.match(/data-annotation-id="ann_cross"/g) ?? []).toHaveLength(4);
    expect(html.match(/data-annotation-badge="1"/g) ?? []).toHaveLength(1);
    expect(html).toContain('<mark data-annotation-id="ann_cross"');
    expect(html).toMatch(/<strong[^>]*><mark data-annotation-id="ann_cross"[^>]*>加粗<\/mark><\/strong>/);
    expect(html).toMatch(/<code[^>]*><mark data-annotation-id="ann_cross"[^>]*>code<\/mark><button[^>]*data-annotation-badge="1"/);
    expect(html).toContain('</code> 结束');
  });

  it('无偏移历史批注在重复短语文本中全消息至多匹配一次', () => {
    const html = textOf(
      renderToString(
        <SafeTextRenderer
          text="重复片段 A；重复片段 B"
          annotations={[
            {
              id: 'ann_legacy_1',
              index: 1,
              messageId: 'm_legacy',
              excerpt: '重复片段',
              comment: '历史无偏移批注',
            },
          ]}
          onAnnotationClick={vi.fn()}
        />,
      ),
    );

    expect(html.match(/data-annotation-id="ann_legacy_1"/g) ?? []).toHaveLength(1);
    expect(html.match(/data-annotation-badge="1"/g) ?? []).toHaveLength(1);
  });
});

describe('Plan 18 U05: AttachmentPreview 三层分流与工作台/系统打开入口', () => {
  it('resolveAttachmentPreviewTier 完整区分 image / pdf / audio / video / archive / text / binary', () => {
    expect(
      resolveAttachmentPreviewTier({ fileName: 'pic.png', imageSrc: 'data:image/png;base64,AA' }),
    ).toBe('image');
    expect(
      resolveAttachmentPreviewTier({ fileName: 'spec.pdf', mediaSrc: 'jiushililu-media://file/pdf1' }),
    ).toBe('pdf');
    expect(
      resolveAttachmentPreviewTier({ fileName: 'spec.pdf', textContent: '提取的 PDF 正文' }),
    ).toBe('text');
    expect(
      resolveAttachmentPreviewTier({ fileName: 'bgm.wav', mediaSrc: 'jiushililu-media://file/aud1' }),
    ).toBe('audio');
    expect(
      resolveAttachmentPreviewTier({ fileName: 'clip.mp4', mediaSrc: 'jiushililu-media://file/vid1' }),
    ).toBe('video');
    expect(resolveAttachmentPreviewTier({ fileName: 'bundle.tar' })).toBe('archive');
    expect(resolveAttachmentPreviewTier({ fileName: 'unknown.bin', isArchive: true })).toBe('archive');
    expect(resolveAttachmentPreviewTier({ fileName: 'notes.ts', textContent: 'export const x = 1;' })).toBe('text');
    expect(resolveAttachmentPreviewTier({ fileName: 'firmware.bin', isBinaryOrUnsupported: true })).toBe('binary');
  });

  it('AttachmentPreview 与 ComposerAttachments 源码完整覆盖 PDF/audio/video/archive/text/binary 分层与三大动作按钮', () => {
    // Radix Dialog.Portal 在无 DOM 的 node SSR 中返回空壳，结合门禁验证各层级 DOM 与动作按钮接线
    expect(attachmentPreviewSrc).toContain("tier === 'audio'");
    expect(attachmentPreviewSrc).toContain("tier === 'video'");
    expect(attachmentPreviewSrc).toContain("tier === 'pdf'");
    expect(attachmentPreviewSrc).toContain("tier === 'archive' || tier === 'binary'");
    expect(attachmentPreviewSrc).toContain('data-preview-tier="tier-1"');
    expect(attachmentPreviewSrc).toContain('data-preview-tier="tier-2"');
    expect(attachmentPreviewSrc).toContain('data-preview-tier="tier-3"');
    expect(attachmentPreviewSrc).toContain("t('chat.previewOpenWorkbench')");
    expect(attachmentPreviewSrc).toContain("t('chat.previewOpenArchive')");
    expect(attachmentPreviewSrc).toContain("t('chat.previewOpenDefault')");

    expect(composerAttachmentsSrc).toContain('onOpenInWorkbench=');
    expect(composerAttachmentsSrc).toContain('onOpenArchiveTree=');
    expect(composerAttachmentsSrc).toContain('sessionId={sessionId}');
    expect(attachmentPreviewSrc).toContain('workbenchOpenExternalPath({ sessionId, targetPath: filePath })');
  });
});

describe('Plan 18 U12: editor-reveal-store 路径规范化与单次消费语义', () => {
  it('支持 Windows 斜杠与大小写路径规范化、多次 peek 不消费、nonce 校验与单次 consume/clear', () => {
    clearPendingEditorReveal();

    expect(normalizeRevealPath('Src\\\\Components\\\\Demo.TSX')).toBe('src/components/demo.tsx');
    expect(revealPathsMatch('src\\Utils\\Format.ts', 'C:\\workspace\\mile90\\src\\utils\\format.ts')).toBe(
      true,
    );

    const created = setPendingEditorReveal({
      sessionId: 'sess_u12',
      path: 'src\\Utils\\Format.TS',
      line: 42.9,
      column: 7,
    });
    expect(created.line).toBe(42);
    expect(created.column).toBe(7);

    // 多次 peek 不破坏待消费条目
    const peek1 = peekPendingEditorReveal('sess_u12', 'F:/repo/src/utils/format.ts');
    const peek2 = peekPendingEditorReveal('sess_u12', 'F:\\repo\\SRC\\UTILS\\FORMAT.TS');
    expect(peek1?.nonce).toBe(created.nonce);
    expect(peek2?.nonce).toBe(created.nonce);

    // 不同会话或错误 nonce 不消费
    expect(peekPendingEditorReveal('sess_other', 'F:/repo/src/utils/format.ts')).toBeNull();
    expect(
      consumePendingEditorReveal('sess_u12', 'F:/repo/src/utils/format.ts', created.nonce + 1),
    ).toBeNull();
    expect(peekPendingEditorReveal('sess_u12', 'F:/repo/src/utils/format.ts')).not.toBeNull();

    // 正确 nonce 消费一次后即失效
    const consumed = consumePendingEditorReveal(
      'sess_u12',
      'F:/repo/src/utils/format.ts',
      created.nonce,
    );
    expect(consumed?.nonce).toBe(created.nonce);
    expect(consumed?.line).toBe(42);
    expect(peekPendingEditorReveal('sess_u12', 'F:/repo/src/utils/format.ts')).toBeNull();
    expect(consumePendingEditorReveal('sess_u12', 'F:/repo/src/utils/format.ts')).toBeNull();

    // clearPendingEditorReveal 主动清除
    setPendingEditorReveal({
      sessionId: 'sess_u12',
      path: 'src/a.ts',
      line: 10,
    });
    expect(peekPendingEditorReveal('sess_u12', 'src/a.ts')).not.toBeNull();
    clearPendingEditorReveal();
    expect(peekPendingEditorReveal('sess_u12', 'src/a.ts')).toBeNull();
  });
});

describe('Plan 18 U13: resolveWorkbenchTabIcon 与 ComposerAttachments 文件图标及语义标签', () => {
  it('resolveWorkbenchTabIcon 为 .html 与 .tsx 返回不同类别的 FileTypeIcon SVG', () => {
    const htmlSvg = textOf(renderToString(<>{resolveWorkbenchTabIcon('editor', 'F:/repo/demo.html')}</>));
    const tsxSvg = textOf(renderToString(<>{resolveWorkbenchTabIcon('editor', 'F:/repo/app.tsx')}</>));

    expect(htmlSvg).toContain('<svg');
    expect(tsxSvg).toContain('<svg');
    expect(htmlSvg).toContain('data-icon-category="html"');
    expect(tsxSvg).toContain('data-icon-category="react"');
    expect(htmlSvg).not.toBe(tsxSvg);
  });

  it('ComposerAttachments 为 .zip/.ts 渲染 FileTypeIcon 并仅在存在语义标签时显示 semantic-tags', () => {
    const items: ComposerAttachment[] = [
      {
        localId: 'att_zip',
        path: 'F:/repo/pack.zip',
        name: 'pack.zip',
        kind: 'text',
        state: 'ok',
        attachment: {
          id: 'a1',
          kind: 'text',
          path: 'F:/repo/pack.zip',
          name: 'pack.zip',
          sha256: 'hash1',
          sizeBytes: 2048,
          mimeType: 'application/zip',
          createdAt: '2026-11-26T00:00:00.000Z',
        },
        previewDataUrl: null,
        message: null,
        semanticLabel: '开心点头',
        semanticTags: ['开心', '打招呼'],
      },
      {
        localId: 'att_ts',
        path: 'F:/repo/main.ts',
        name: 'main.ts',
        kind: 'text',
        state: 'ok',
        attachment: {
          id: 'a2',
          kind: 'text',
          path: 'F:/repo/main.ts',
          name: 'main.ts',
          sha256: 'hash2',
          sizeBytes: 512,
          mimeType: null,
          createdAt: '2026-11-26T00:00:00.000Z',
        },
        previewDataUrl: null,
        message: null,
      },
    ];

    const html = textOf(
      renderToString(
        <ComposerAttachments items={items} onRemove={vi.fn()} sessionId="sess_u13" />,
      ),
    );
    expect(html).toContain('data-icon-category="archive"');
    expect(html).toContain('data-icon-category="typescript"');
    expect(html.match(/data-testid="composer-attachment-semantic-tags"/g) ?? []).toHaveLength(1);
    expect(html).toContain('语义：开心点头 · 开心 · 打招呼');
  });
});

describe('Plan 18 U14: UsageStatsPane 趋势明细栏单行横向滚动防裁切', () => {
  it('usage-trend-detail-bar 使用 h-[32px]、overflow-x-auto、no-scrollbar-x、whitespace-nowrap 且不使用 overflow-hidden', () => {
    const overview: UsageStatsOverview = {
      generatedAt: '2026-11-26T00:00:00.000Z',
      rangeDays: 7,
      totalTokens: 12000,
      inputTokens: 8000,
      outputTokens: 4000,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalCalls: 6,
      unattachedSessionCalls: 0,
      unattachedSessionTokens: 0,
      peakDailyTokens: 6000,
      peakDailyDate: '2026-11-25',
      longestChatDurationMs: 120_000,
      currentStreakDays: 2,
      longestStreakDays: 5,
      heatmapDays: [
        {
          date: '2026-11-25',
          totalTokens: 6000,
          inputTokens: 4000,
          outputTokens: 2000,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          calls: 3,
        },
      ],
      trendDates: ['2026-11-24', '2026-11-25'],
      trendSeries: [
        {
          key: 'openai:gpt-4o',
          providerId: 'openai',
          modelId: 'gpt-4o',
          totalTokens: 8000,
          points: [
            { date: '2026-11-24', totalTokens: 3000 },
            { date: '2026-11-25', totalTokens: 5000 },
          ],
        },
        {
          key: 'anthropic:claude-sonnet',
          providerId: 'anthropic',
          modelId: 'claude-sonnet',
          totalTokens: 4000,
          points: [
            { date: '2026-11-24', totalTokens: 1500 },
            { date: '2026-11-25', totalTokens: 2500 },
          ],
        },
      ],
      models: [
        {
          key: 'openai:gpt-4o',
          providerId: 'openai',
          modelId: 'gpt-4o',
          totalTokens: 8000,
          inputTokens: 5000,
          outputTokens: 3000,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          calls: 4,
          share: 0.67,
        },
      ],
    };

    const html = textOf(renderToString(<UsageStatsPane initialOverview={overview} />));
    const barMatch = /data-testid="usage-trend-detail-bar"[^>]*class="([^"]+)"/.exec(html);
    expect(barMatch).not.toBeNull();
    const classes = barMatch![1]!;
    expect(classes).toContain('h-[32px]');
    expect(classes).toContain('overflow-x-auto');
    expect(classes).toContain('no-scrollbar-x');
    expect(classes).toContain('whitespace-nowrap');
    expect(classes).not.toContain('overflow-hidden');

    expect(usageStatsPaneSrc).toContain('ref={attachHorizontalWheel}');
  });

  it('U05 / U01 / U02 / U10 / U12 verifier 缺陷补强源码回归检查', () => {
    // U05：AttachmentPreview 不吞 media/office 异步错误，且输入台/时间线不传递吞错的 onOpenSystemDefault
    expect(attachmentPreviewSrc).toContain('.workbenchReadMediaPreview({ sessionId, targetPath: filePath })');
    expect(attachmentPreviewSrc).toContain('.workbenchPreviewOffice({ sessionId, targetPath: filePath })');
    expect(attachmentPreviewSrc).not.toContain('.catch(() => undefined)');
    expect(composerAttachmentsSrc).not.toContain('onOpenSystemDefault=');
    expect(timelineListSrc).not.toContain('onOpenSystemDefault=');

    // U01 / P2-10：主会话 ErrorBoundary 崩溃恢复切换到新会话并重建边界 key，不滞留在已崩溃的活跃会话
    expect(appSrc).toContain('onAskAi={handleOpenMainCrashPreview}');
    expect(actionSource).toContain('setMainCrashRecoverToNewSession(true)');
    expect(dialogSource).toContain('if (!mainCrashRecoverToNewSession && activeSessionIdRef.current)');
    expect(dialogSource).toContain('setMainBoundaryKey((k) => k + 1)');

    // U02：非受控 Composer 切会话时无条件按草稿同步 localAnnotations
    expect(composerSrc).toContain('if (annotationsProp === undefined) {\n      setLocalAnnotations(decodedDraft.annotations);');

    // U10：工作台插入直通 ComposerHandle.insertFromPlugin，保留语义标签与 imageDataUrl
    expect(composerSrc).toContain('insertFromPlugin?(payload: PluginComposerInsertPayload): void;');
    expect(actionSource).toContain('composerHandleRef.current.insertFromPlugin(payload)');

    // U04：用户消息 chip 忽略选区偏移，legacy 链接批注使用 trailingBadges 不嵌套 button
    expect(timelineListSrc).toContain('data-annotation-ignore="true"');
  });
});
