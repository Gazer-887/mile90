import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  FileTypeIcon,
  resolveFileIconSpec,
} from '../../src/renderer/src/components/common/file-icons';
import { HtmlPreviewView } from '../../src/renderer/src/components/workbench/previews/HtmlPreviewView';
import {
  TAB_KIND_META,
  resolveWorkbenchTabIcon,
} from '../../src/renderer/src/components/workbench/tab-meta';

function readSource(relPath: string): string {
  return fs.readFileSync(path.resolve(process.cwd(), relPath), 'utf8');
}

describe('Plan 18 #5 & #11: HTML split layout and multi-language file icons', () => {
  it('resolveFileIconSpec maps folders and all required language/document categories', () => {
    expect(resolveFileIconSpec('src', { isDir: true, isOpen: false })).toMatchObject({
      category: 'folder',
      color: '#c28638',
    });
    expect(resolveFileIconSpec('src', { isDir: true, isOpen: true })).toMatchObject({
      category: 'folder',
      label: 'Open Folder',
    });

    const cases: Array<[string, string, string, string?]> = [
      ['app.ts', 'typescript', '#3178c6', 'TS'],
      ['App.tsx', 'react', '#0284c7', 'TSX'],
      ['index.jsx', 'react', '#0284c7', 'JSX'],
      ['util.mjs', 'javascript', '#d97706', 'JS'],
      ['main.py', 'python', '#2563eb', 'PY'],
      ['lib.rs', 'rust', '#b45309', 'RS'],
      ['server.go', 'go', '#0891b2', 'GO'],
      ['Main.java', 'java', '#dc2626'],
      ['core.cpp', 'cpp', '#4f46e5'],
      ['Program.cs', 'csharp', '#7c3aed'],
      ['page.html', 'html', '#ea580c'],
      ['styles.scss', 'style', '#2563eb'],
      ['package.json', 'json', '#ca8a04'],
      ['config.yaml', 'config', '#059669'],
      ['.env.local', 'config', '#059669'],
      ['README.md', 'markdown', '#334155'],
      ['schema.sql', 'sql', '#0d9488'],
      ['deploy.ps1', 'shell', '#16a34a'],
      ['manual.pdf', 'pdf', '#dc2626', 'PDF'],
      ['logo.png', 'image', '#9333ea'],
      ['clip.mp4', 'media', '#7c3aed'],
      ['bundle.zip', 'archive', '#b45309'],
      ['report.docx', 'office-word', '#1d4ed8'],
      ['data.xlsx', 'office-sheet', '#15803d'],
      ['slides.pptx', 'office-slide', '#c2410c'],
      ['unknown.xyz', 'generic', '#64748b'],
    ];

    for (const [fileName, category, color, badgeText] of cases) {
      const spec = resolveFileIconSpec(fileName);
      expect(spec.category).toBe(category);
      expect(spec.color).toBe(color);
      if (badgeText !== undefined) {
        expect(spec.badgeText).toBe(badgeText);
      }
    }
  });

  it('renders crisp SVG icons for FileTypeIcon and tab-meta under SSR', () => {
    const tsSvg = renderToString(<FileTypeIcon fileName="src/index.ts" size={16} />);
    expect(tsSvg).toContain('data-icon-category="typescript"');
    expect(tsSvg).toContain('>TS<');

    const folderOpenSvg = renderToString(<FileTypeIcon fileName="src" isDir isOpen size={14} />);
    expect(folderOpenSvg).toContain('data-icon-category="folder"');

    const editorMetaSvg = renderToString(<>{TAB_KIND_META.editor.icon}</>);
    expect(editorMetaSvg).toContain('data-icon-category="typescript"');

    const pyTabSvg = renderToString(
      <>{resolveWorkbenchTabIcon('editor', '/ws/train.py', 16)}</>,
    );
    expect(pyTabSvg).toContain('data-icon-category="python"');
    expect(pyTabSvg).toContain('>PY<');
  });

  it('keeps HtmlPreviewView free of duplicate toolbar and enforces side-by-side split in EditorPane', () => {
    const htmlView = renderToString(
      <HtmlPreviewView filePath="/ws/index.html" content="<p>hi</p>" onOpenInBrowser={() => {}} />,
    );
    expect(htmlView).toContain('<iframe');
    expect(htmlView).toContain('sandbox=""');
    expect(htmlView).not.toContain('在内置浏览器中打开');
    expect(htmlView).not.toContain('沙箱只读预览（已禁用脚本与外部请求）');

    const editorSrc = readSource('src/renderer/src/components/workbench/EditorPane.tsx');
    expect(editorSrc).toContain('flex-1 min-h-0 min-w-0 flex flex-row overflow-hidden');
    expect(editorSrc).toContain('flex-1 min-w-0 border-l border-[var(--border-hairline)]');
    expect(editorSrc).toContain("title={t('workbench.closeSplitPreview')}");
    expect(editorSrc).toContain("aria-label={t('workbench.closeSplitPreview')}");
    expect(editorSrc).toContain("setHtmlMode('source')");
  });
});
