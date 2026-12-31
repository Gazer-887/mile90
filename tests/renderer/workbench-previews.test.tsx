import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  EditorPane,
  WorkbenchMediaPreviewView,
  isCsvFilePath,
  isHtmlFilePath,
  isMarkdownFilePath,
  isMediaOrBinaryPreviewPath,
} from '../../src/renderer/src/components/workbench/EditorPane';
import { ArchivePreviewView } from '../../src/renderer/src/components/workbench/previews/ArchivePreviewView';
import {
  CsvPreviewView,
  parseDelimitedText,
} from '../../src/renderer/src/components/workbench/previews/CsvPreviewView';
import { FontPreviewView } from '../../src/renderer/src/components/workbench/previews/FontPreviewView';
import { HtmlPreviewView } from '../../src/renderer/src/components/workbench/previews/HtmlPreviewView';
import { OfficePreviewView } from '../../src/renderer/src/components/workbench/previews/OfficePreviewView';
import { SqlitePreviewView } from '../../src/renderer/src/components/workbench/previews/SqlitePreviewView';

describe('workbench multi-format previews & CSP', () => {
  it('updates renderer index.html CSP for jiushililu-media without relaxing script-src', () => {
    const html = fs.readFileSync(
      path.resolve(process.cwd(), 'src', 'renderer', 'index.html'),
      'utf8',
    );
    expect(html).toContain("script-src 'self';");
    expect(html).toContain("style-src 'self' 'unsafe-inline';");
    expect(html).toContain("img-src 'self' data: blob: jiushililu-media:;");
    expect(html).toContain(
      "media-src 'self' data: blob: jiushililu-wallpaper: jiushililu-media:;",
    );
    expect(html).toContain("font-src 'self' data: blob: jiushililu-media:;");
    expect(html).toContain("connect-src 'self' jiushililu-media:;");
    expect(html).toContain("frame-src 'self' blob: jiushililu-media:;");
    expect(html).toContain("object-src 'self' blob: jiushililu-media:;");
  });

  it('parseDelimitedText handles RFC-4180 quotes, escaped quotes, embedded commas/newlines, and TSV', () => {
    expect(parseDelimitedText('', ',')).toEqual([]);

    const csv = 'name,note,score\r\n"Alice, A.","line1\n""quoted""",95\r\nBob,plain,88\r\n';
    expect(parseDelimitedText(csv, ',')).toEqual([
      ['name', 'note', 'score'],
      ['Alice, A.', 'line1\n"quoted"', '95'],
      ['Bob', 'plain', '88'],
    ]);

    const tsv = 'col1\tcol2\n"a\tb"\t123';
    expect(parseDelimitedText(tsv, '\t')).toEqual([
      ['col1', 'col2'],
      ['a\tb', '123'],
    ]);
  });

  it('path helpers classify markdown, csv/tsv, html, and media/audio/binary extensions', () => {
    expect(isMarkdownFilePath('/ws/README.md')).toBe(true);
    expect(isCsvFilePath('/ws/data.csv')).toBe(true);
    expect(isCsvFilePath('/ws/data.TSV')).toBe(true);
    expect(isCsvFilePath('/ws/data.txt')).toBe(false);
    expect(isHtmlFilePath('/ws/index.html')).toBe(true);
    expect(isHtmlFilePath('/ws/page.HTM')).toBe(true);
    expect(isHtmlFilePath('/ws/app.tsx')).toBe(false);

    expect(isMediaOrBinaryPreviewPath('/ws/song.mp3')).toBe(true);
    expect(isMediaOrBinaryPreviewPath('/ws/audio.flac')).toBe(true);
    expect(isMediaOrBinaryPreviewPath('/ws/voice.opus')).toBe(true);
    expect(isMediaOrBinaryPreviewPath('/ws/font.woff2')).toBe(true);
    expect(isMediaOrBinaryPreviewPath('/ws/archive.zip')).toBe(true);
    expect(isMediaOrBinaryPreviewPath('/ws/data.sqlite3')).toBe(true);
  });

  it('renders CsvPreviewView, HtmlPreviewView, OfficePreviewView, SqlitePreviewView, FontPreviewView, ArchivePreviewView safely under SSR', () => {
    const csvHtml = renderToString(
      <CsvPreviewView filePath="/ws/users.csv" content={'id,name\n1,Alice\n2,Bob'} />,
    ).replace(/<!-- -->/g, '');
    expect(csvHtml).toContain('Alice');
    expect(csvHtml).toContain('共 2 行 · 2 列');

    const htmlView = renderToString(
      <HtmlPreviewView
        filePath="/ws/demo.html"
        content="<h1>Hello</h1>"
        onOpenInBrowser={() => {}}
      />,
    );
    expect(htmlView).toContain('sandbox=""');
    expect(htmlView).not.toContain('在内置浏览器中打开');
    expect(htmlView).not.toContain('沙箱只读预览（已禁用脚本与外部请求）');
    expect(htmlView).toContain('&lt;h1&gt;Hello&lt;/h1&gt;');

    const officeHtml = renderToString(
      <OfficePreviewView sessionId="s1" filePath="/ws/report.docx" sizeBytes={2048} />,
    );
    expect(officeHtml).toContain('只读预览');
    expect(officeHtml).toContain('用系统默认程序打开');

    const sqliteHtml = renderToString(
      <SqlitePreviewView sessionId="s1" filePath="/ws/app.db" sizeBytes={4096} />,
    );
    expect(sqliteHtml).toContain('只读浏览');

    const fontHtml = renderToString(
      <FontPreviewView
        filePath="/ws/inter.woff2"
        sizeBytes={10240}
        mediaUrl="jiushililu-media://file/tok"
      />,
    ).replace(/<!-- -->/g, '');
    expect(fontHtml).toContain('天地玄黄 宇宙洪荒 · AaBbCc 0123456789');
    expect(fontHtml).toContain('14 px');
    expect(fontHtml).toContain('48 px');

    const archiveHtml = renderToString(
      <ArchivePreviewView sessionId="s1" filePath="/ws/bundle.zip" sizeBytes={8192} />,
    );
    expect(archiveHtml).toContain('解压到当前文件夹');
    expect(archiveHtml).toContain('解压到同名子目录');
  });

  it('renders WorkbenchMediaPreviewView for mediaUrl, audio, pdf, font, office, sqlite, archive and EditorPane SSR', () => {
    const imgHtml = renderToString(
      <WorkbenchMediaPreviewView
        sessionId="s1"
        preview={{
          path: '/ws/pic.png',
          kind: 'image',
          mimeType: 'image/png',
          sizeBytes: 1200,
          dataUrl: null,
          mediaUrl: 'jiushililu-media://file/img1',
        }}
      />,
    );
    expect(imgHtml).toContain('src="jiushililu-media://file/img1"');

    const audioHtml = renderToString(
      <WorkbenchMediaPreviewView
        sessionId="s1"
        preview={{
          path: '/ws/track.mp3',
          kind: 'audio',
          mimeType: 'audio/mpeg',
          sizeBytes: 2400,
          dataUrl: null,
          mediaUrl: 'jiushililu-media://file/aud1',
        }}
      />,
    );
    expect(audioHtml).toContain('<audio');
    expect(audioHtml).toContain('src="jiushililu-media://file/aud1"');

    const pdfIframeHtml = renderToString(
      <WorkbenchMediaPreviewView
        sessionId="s1"
        preview={{
          path: '/ws/doc.pdf',
          kind: 'pdf',
          mimeType: 'application/pdf',
          sizeBytes: 5000,
          dataUrl: null,
          mediaUrl: 'jiushililu-media://file/pdf1',
        }}
      />,
    );
    expect(pdfIframeHtml).toContain('<iframe');
    expect(pdfIframeHtml).toContain('src="jiushililu-media://file/pdf1"');

    const pdfFallbackHtml = renderToString(
      <WorkbenchMediaPreviewView
        sessionId="s1"
        preview={{
          path: '/ws/doc.pdf',
          kind: 'pdf',
          mimeType: 'application/pdf',
          sizeBytes: 5000,
          dataUrl: null,
          mediaUrl: null,
        }}
      />,
    );
    expect(pdfFallbackHtml).toContain('PDF 文档');

    const editorHtml = renderToString(
      <EditorPane
        sessionId="s1"
        filePath={null}
        themeMode="light"
        onOpenInBrowser={() => {}}
      />,
    );
    expect(editorHtml).toContain('未打开文件');
  });
});
