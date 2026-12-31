import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { computeSelectionPopoverPosition } from '../../src/renderer/src/components/chat/MessageSelectionPopover';

function readSource(relPath: string): string {
  return fs.readFileSync(path.resolve(process.cwd(), relPath), 'utf8');
}

describe('message selection quote & annotate popover (C-4 / F-11)', () => {
  it('centers popover above selection and clamps to viewport boundaries', () => {
    const centered = computeSelectionPopoverPosition(
      { left: 300, right: 420, top: 200, bottom: 224, width: 120, height: 24 },
      { width: 1280, height: 800 },
    );
    // centerX = 360, width = 176 -> 360 - 88 = 272; top = 200 - 34 - 8 = 158
    expect(centered).toEqual({ left: 272, top: 158 });

    // Near top-left edge: falls back below selection and clamps left to margin (8)
    const clampedTopLeft = computeSelectionPopoverPosition(
      { left: 2, right: 40, top: 6, bottom: 24, width: 38, height: 18 },
      { width: 1280, height: 800 },
    );
    expect(clampedTopLeft.left).toBe(8);
    expect(clampedTopLeft.top).toBe(32);

    // Near bottom-right edge: clamps within viewport
    const clampedBottomRight = computeSelectionPopoverPosition(
      { left: 1200, right: 1275, top: 760, bottom: 790, width: 75, height: 30 },
      { width: 1280, height: 800 },
    );
    expect(clampedBottomRight.left).toBe(1280 - 176 - 8);
    expect(clampedBottomRight.top).toBe(760 - 34 - 8);
  });

  it('renders via createPortal(document.body) with z-[60], Escape dismissal, and non-blocking native copy', () => {
    const popoverSrc = readSource(
      'src/renderer/src/components/chat/MessageSelectionPopover.tsx',
    );
    const timelineSrc = readSource('src/renderer/src/components/chat/TimelineList.tsx');

    expect(popoverSrc).toContain('createPortal(');
    expect(popoverSrc).toContain('document.body');
    expect(popoverSrc).toContain('z-[60]');
    expect(popoverSrc).toContain("event.key === 'Escape'");
    expect(popoverSrc).toContain("t('chat.selectionQuote')");
    expect(popoverSrc).toContain("t('chat.selectionAnnotate')");
    // 不拦截系统原生复制与右键菜单
    expect(popoverSrc).not.toContain("addEventListener('copy'");
    expect(popoverSrc).not.toContain("addEventListener('contextmenu'");

    // 消息正文气泡标记与 Portal 挂载
    expect(timelineSrc).toContain('data-message-selectable="true"');
    expect(timelineSrc).toContain('<MessageSelectionPopover');
    expect(timelineSrc).toContain('onQuoteSelection');
    expect(timelineSrc).toContain('onAnnotateSelection');
  });

  it('appends inline quote chip in conversation actions without plain-text [引用对话]/[批注] and focuses composer', () => {
    const appSrc = readSource('src/renderer/src/hooks/useConversationActions.ts');
    const composerSrc = readSource('src/renderer/src/components/chat/Composer.tsx');

    expect(appSrc).toContain('handleQuoteOrAnnotateSelection');
    expect(appSrc).toContain('encodeQuoteChip');
    expect(appSrc).toContain('insertQuoteChip');
    expect(appSrc).toContain('composerHandleRef.current?.focus()');
    const fnMatch = appSrc.match(/const handleQuoteOrAnnotateSelection = [\s\S]*?\n {2}\};/);
    expect(fnMatch).not.toBeNull();
    expect(fnMatch?.[0]).not.toContain("'[引用对话]'");
    expect(fnMatch?.[0]).not.toContain("'[批注]'");
    expect(composerSrc).toContain('focus(): void;');
    expect(composerSrc).toContain('inlineFocusRef.current?.focus()');
  });
});
