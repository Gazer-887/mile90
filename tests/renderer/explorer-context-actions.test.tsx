import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  ExplorerPane,
  isHtmlPreviewPath,
  isZipArchivePath,
  resolveExplorerContextActions,
} from '../../src/renderer/src/components/workbench/ExplorerPane';
import { RightWorkbench } from '../../src/renderer/src/components/workbench/RightWorkbench';
import type { WorkbenchTabState } from '../../src/shared/workbench-window';

function readSource(relPath: string): string {
  return fs.readFileSync(path.resolve(process.cwd(), relPath), 'utf8');
}

describe('explorer context actions & browser url wiring', () => {
  const workspaceRoot = 'F:\\demo-workspace';

  it('recognizes HTML preview paths and ZIP archive paths case-insensitively', () => {
    expect(isHtmlPreviewPath('index.html')).toBe(true);
    expect(isHtmlPreviewPath('F:\\demo-workspace\\pages\\ABOUT.HTM')).toBe(true);
    expect(isHtmlPreviewPath('src/app.tsx')).toBe(false);
    expect(isHtmlPreviewPath('archive.zip')).toBe(false);

    expect(isZipArchivePath('bundle.zip')).toBe(true);
    expect(isZipArchivePath('F:\\demo-workspace\\DIST.ZIP')).toBe(true);
    expect(isZipArchivePath('bundle.tar.gz')).toBe(false);
    expect(isZipArchivePath('index.html')).toBe(false);
  });

  it('resolves context menu actions for html, zip, normal file, directory, and workspace root', () => {
    expect(
      resolveExplorerContextActions(
        { kind: 'file', path: 'F:\\demo-workspace\\preview.html' },
        workspaceRoot,
      ),
    ).toEqual({
      showOpenInBrowser: true,
      showExtractArchive: false,
      showCompressArchive: true,
    });

    expect(
      resolveExplorerContextActions(
        { kind: 'file', path: 'F:\\demo-workspace\\release.zip' },
        workspaceRoot,
      ),
    ).toEqual({
      showOpenInBrowser: false,
      showExtractArchive: true,
      showCompressArchive: true,
    });

    expect(
      resolveExplorerContextActions(
        { kind: 'file', path: 'F:\\demo-workspace\\README.md' },
        workspaceRoot,
      ),
    ).toEqual({
      showOpenInBrowser: false,
      showExtractArchive: false,
      showCompressArchive: true,
    });

    expect(
      resolveExplorerContextActions(
        { kind: 'directory', path: 'F:\\demo-workspace\\src' },
        workspaceRoot,
      ),
    ).toEqual({
      showOpenInBrowser: false,
      showExtractArchive: false,
      showCompressArchive: true,
    });

    expect(
      resolveExplorerContextActions(
        { kind: 'directory', path: workspaceRoot },
        workspaceRoot,
      ),
    ).toEqual({
      showOpenInBrowser: false,
      showExtractArchive: false,
      showCompressArchive: false,
    });
  });

  it('renders ExplorerPane and RightWorkbench with browser tab initialUrl/navigationNonce cleanly in SSR', () => {
    const explorerHtml = renderToString(
      <ExplorerPane
        sessionId="sess-1"
        workspaceRoot={workspaceRoot}
        onOpenInBrowser={() => {}}
      />,
    );
    expect(explorerHtml).toContain('工作区文件树');

    const tabs: WorkbenchTabState[] = [
      {
        id: 'tab-browser-1',
        kind: 'browser',
        title: 'Preview',
        pane: 'primary',
        selectedFilePath: null,
        initialUrl: 'http://127.0.0.1:43210/index.html',
        initialUrlNonce: 2,
        dirty: false,
        ptyId: null,
        detachedWindowId: null,
      },
    ];

    const workbenchHtml = renderToString(
      <RightWorkbench
        sessionId="sess-1"
        workspaceRoot={workspaceRoot}
        sessionFileChanges={[]}
        themeMode="light"
        tabs={tabs}
        activePrimaryTabId="tab-browser-1"
        activeSecondaryTabId={null}
        splitOpen={false}
        isFullscreen={false}
        onAddTab={() => {}}
        onSelectTab={() => {}}
        onCloseTab={() => {}}
        onToggleSplit={() => {}}
        onToggleFullscreen={() => {}}
        onCloseWorkbench={() => {}}
        onOpenInBrowser={() => {}}
      />,
    );
    expect(workbenchHtml).toContain('Preview');
  });

  it('wires ExplorerPane, BrowserPane, RightWorkbench, WorkbenchTabContent, and App.tsx contracts', () => {
    const explorerSrc = readSource('src/renderer/src/components/workbench/ExplorerPane.tsx');
    expect(explorerSrc).toContain("aria-label={t('workbench.explorerContextMenu')}");
    expect(explorerSrc).toContain("t('workbench.openInBuiltinBrowser')");
    expect(explorerSrc).toContain("t('workbench.extractHere')");
    expect(explorerSrc).toContain("t('workbench.extractToFolder')");
    expect(explorerSrc).toContain("t('workbench.explorerZip')");
    expect(explorerSrc).toContain('workbenchExtractArchive');
    expect(explorerSrc).toContain('workbenchCompressArchive');

    const browserSrc = readSource('src/renderer/src/components/workbench/BrowserPane.tsx');
    expect(browserSrc).toContain('navigationNonce?: number');
    expect(browserSrc).toContain('existingPage.url !== initialUrl');
    expect(browserSrc).toContain('lastConsumedNavKeyRef');
    expect(browserSrc).toContain('runNavigation((b, id) => b.navigate(id, initialUrl))');

    const rightWorkbenchSrc = readSource('src/renderer/src/components/workbench/RightWorkbench.tsx');
    expect(rightWorkbenchSrc).toContain('onOpenInBrowser?:');
    expect(rightWorkbenchSrc).toContain('initialUrl={tab.initialUrl ?? undefined}');
    expect(rightWorkbenchSrc).toContain('navigationNonce={tab.initialUrlNonce ?? 0}');

    const tabContentSrc = readSource('src/renderer/src/components/workbench/WorkbenchTabContent.tsx');
    expect(tabContentSrc).toContain('onOpenInBrowser?:');

    const appSrc = readSource('src/renderer/src/App.tsx');
    expect(appSrc).toContain('handleOpenHtmlInBrowser');
    expect(readSource('src/renderer/src/hooks/useWorkbenchActions.ts')).toContain('workbenchServeHtmlForBrowser');
    expect(appSrc).toContain('onOpenInBrowser={handleOpenHtmlInBrowser}');
  });
});
