import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkbenchMediaPreviewView } from '../../src/renderer/src/components/workbench/EditorPane';
import {
  __resetWorkbenchLayoutForTests,
  getLayoutSnapshot,
  initWorkbenchLayout,
  setTabFile,
} from '../../src/renderer/src/services/workbench-layout-client';
import { createEmptyWorkbenchLayout, type WorkbenchLayoutSnapshot } from '../../src/shared/workbench-window';

function readSource(relPath: string): string {
  return fs.readFileSync(path.resolve(process.cwd(), relPath), 'utf8');
}

describe('workbench tab file sync & media preview (F-01)', () => {
  const originalWindow = (globalThis as { window?: unknown }).window;

  beforeEach(() => {
    __resetWorkbenchLayoutForTests();
  });

  afterEach(() => {
    __resetWorkbenchLayoutForTests();
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = originalWindow;
    }
  });

  it('setTabFile calls desktop.workbenchLayoutSetTabFile and updates snapshot', async () => {
    const initial: WorkbenchLayoutSnapshot = {
      ...createEmptyWorkbenchLayout(),
      revision: 1,
      main: {
        ...createEmptyWorkbenchLayout().main,
        tabs: [
          {
            id: 'tab_editor_1',
            kind: 'editor',
            title: 'e2e-doc.pdf',
            pane: 'primary',
            selectedFilePath: '/ws/e2e-doc.pdf',
            dirty: false,
            ptyId: null,
            detachedWindowId: null,
          },
        ],
        activePrimaryTabId: 'tab_editor_1',
      },
    };
    const updated: WorkbenchLayoutSnapshot = {
      ...initial,
      revision: 2,
      main: {
        ...initial.main,
        tabs: [
          {
            ...initial.main.tabs[0]!,
            title: 'test-image.png',
            selectedFilePath: '/ws/test-image.png',
          },
        ],
      },
    };

    const workbenchLayoutSetTabFile = vi.fn(async () => updated);
    (globalThis as { window?: unknown }).window = {
      jiushililu: {
        workbenchLayoutGet: vi.fn(async () => initial),
        onWorkbenchLayout: vi.fn(() => () => {}),
        workbenchLayoutGetWindowInfo: vi.fn(async () => null),
        workbenchLayoutSetTabFile,
      },
    };

    await initWorkbenchLayout();
    const next = await setTabFile('tab_editor_1', '/ws/test-image.png', 'test-image.png');

    expect(workbenchLayoutSetTabFile).toHaveBeenCalledWith({
      tabId: 'tab_editor_1',
      filePath: '/ws/test-image.png',
      title: 'test-image.png',
    });
    expect(next.main.tabs[0]?.title).toBe('test-image.png');
    expect(getLayoutSnapshot().main.tabs[0]?.selectedFilePath).toBe('/ws/test-image.png');
  });

  it('setTabFile degrades gracefully when desktop.workbenchLayoutSetTabFile is absent', async () => {
    (globalThis as { window?: unknown }).window = {
      jiushililu: {
        workbenchLayoutGet: vi.fn(async () => createEmptyWorkbenchLayout()),
        onWorkbenchLayout: vi.fn(() => () => {}),
      },
    };

    await initWorkbenchLayout();
    const result = await setTabFile('tab_editor_1', '/ws/test-image.png', 'test-image.png');
    expect(result.main.tabs).toEqual([]);
  });

  it('renders 1x1 PNG preview with neutral checkerboard backdrop and visible frame', () => {
    const html = renderToString(
      React.createElement(WorkbenchMediaPreviewView, {
        sessionId: 'sess_1',
        preview: {
          path: '/ws/pixel.png',
          kind: 'image',
          mimeType: 'image/png',
          sizeBytes: 68,
          dataUrl:
            'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
        },
      }),
    );

    expect(html).toContain('data-testid="media-preview-checkerboard"');
    expect(html).toContain('var(--bg-island)');
    expect(html).toContain('var(--border-hairline)');
    expect(html).toContain('min-w-[64px]');
    expect(html).toContain('min-h-[64px]');
    expect(html).toContain('pixel.png');
  });

  it('hides text/code toolbar when activeMediaPreview is present and wires onActiveFileChange across workbench hosts', () => {
    const editorSrc = readSource('src/renderer/src/components/workbench/EditorPane.tsx');
    const rightWorkbenchSrc = readSource('src/renderer/src/components/workbench/RightWorkbench.tsx');
    const tabContentSrc = readSource('src/renderer/src/components/workbench/WorkbenchTabContent.tsx');
    const detachedSrc = readSource('src/renderer/src/components/workbench/DetachedWorkbenchWindow.tsx');

    expect(editorSrc).toContain('{!activeMediaPreview ? (');
    expect(editorSrc).toContain('data-testid="editor-text-toolbar"');
    expect(rightWorkbenchSrc).toContain('onActiveFileChange');
    expect(rightWorkbenchSrc).toContain('setTabFile(');
    expect(tabContentSrc).toContain('onActiveFileChange');
    expect(tabContentSrc).toContain('setTabFile(');
    expect(detachedSrc).toContain('onActiveFileChange={handleActiveFileChange}');
    expect(detachedSrc).toContain('setTabFile(');
  });
});
