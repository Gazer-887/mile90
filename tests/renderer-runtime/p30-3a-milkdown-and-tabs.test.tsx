import React from 'react';
import { renderToString } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_RICH_MARKDOWN_BYTES,
  MilkdownMarkdownEditor,
  detectRichMarkdownDowngradeReason,
  extractMarkdownDocument,
  reassembleMarkdownDocument,
} from '@renderer/components/workbench/MilkdownMarkdownEditor';
import {
  clearAllCachedBuffersForTest,
  dropCachedBuffer,
  getCachedBuffer,
  normalizeEditorPathKey,
  rememberDirtyBuffer,
} from '@renderer/components/workbench/EditorPane';
import { resolveTabFilePaths } from '@renderer/components/workbench/RightWorkbench';
import {
  batchPurgeDeletedSessions,
  batchRestoreDeletedSessions,
} from '@renderer/components/settings/ArchiveManagerPane';

afterEach(() => {
  clearAllCachedBuffersForTest();
});

describe('P30-3A · Milkdown 无损保护与降级护栏（3.0-R8-2）', () => {
  it('剥离与拼回严格保留 UTF-8 BOM、YAML frontmatter 原文与 CRLF 行尾', () => {
    const raw =
      '\uFEFF---\r\ntitle: 测试文档\r\ntags:\r\n  - milkdown\r\n  - gfm\r\n---\r\n# 标题\r\n\r\n- [ ] 待办\r\n';
    const extracted = extractMarkdownDocument(raw);
    expect(extracted.bom).toBe('\uFEFF');
    expect(extracted.eol).toBe('\r\n');
    expect(extracted.frontmatter).toBe('---\ntitle: 测试文档\ntags:\n  - milkdown\n  - gfm\n---\n');
    expect(extracted.body).toBe('# 标题\n\n- [ ] 待办\n');

    const editedBody = '# 标题（已改）\n\n- [x] 待办\n';
    const rebuilt = reassembleMarkdownDocument(extracted, editedBody);
    expect(rebuilt).toBe(
      '\uFEFF---\r\ntitle: 测试文档\r\ntags:\r\n  - milkdown\r\n  - gfm\r\n---\r\n# 标题（已改）\r\n\r\n- [x] 待办\r\n',
    );
  });

  it('>200KB 与块级原生 HTML 自动降级，围栏代码块内的 <div> 不误降级', () => {
    const normal = '# Hello\n\n```html\n<div class="demo">inside fence</div>\n```\n\n| A | B |\n| - | - |\n| 1 | 2 |\n';
    expect(detectRichMarkdownDowngradeReason(normal)).toBeNull();

    const withRawHtml = '# Doc\n\n<div class="callout">\n  custom\n</div>\n';
    expect(detectRichMarkdownDowngradeReason(withRawHtml)).toBe('raw_html');

    const oversized = 'a'.repeat(MAX_RICH_MARKDOWN_BYTES + 1);
    expect(detectRichMarkdownDowngradeReason(oversized)).toBe('too_large');

    const htmlRich = renderToString(
      <MilkdownMarkdownEditor
        filePath="README.md"
        value={normal}
        externalSyncVersion={0}
        onChange={() => undefined}
        onSwitchToSource={() => undefined}
      />,
    );
    expect(htmlRich).toContain('data-testid="milkdown-rich-editor"');

    const htmlDowngrade = renderToString(
      <MilkdownMarkdownEditor
        filePath="raw.md"
        value={withRawHtml}
        externalSyncVersion={0}
        onChange={() => undefined}
        onSwitchToSource={() => undefined}
      />,
    );
    expect(htmlDowngrade).toContain('data-testid="milkdown-downgrade-view"');
    expect(htmlDowngrade).toContain('data-downgrade-reason="raw_html"');
    expect(htmlDowngrade).toContain('data-testid="milkdown-switch-source"');
  });

  it('识别嵌套引用、注释和独占一行的自定义 HTML，同时跳过引用内的围栏代码', () => {
    expect(detectRichMarkdownDowngradeReason('> <div>\n> raw\n> </div>\n')).toBe('raw_html');
    expect(detectRichMarkdownDowngradeReason('<!-- kept verbatim -->\n\n# Title\n')).toBe('raw_html');
    expect(detectRichMarkdownDowngradeReason('<custom-block>\nvalue\n</custom-block>\n')).toBe('raw_html');
    expect(detectRichMarkdownDowngradeReason('> ~~~html\n> <div>\n> ~~~\n')).toBeNull();
  });
});

describe('P30-3A · 文件页签右键路径 & Windows 大小写缓冲键（3.0-R8-1 / 3.0-SWM-9③）', () => {
  it('resolveTabFilePaths 正确算绝对/相对路径，功能页签无 filePath 返回 null', () => {
    expect(resolveTabFilePaths(null, 'F:\\Repo')).toBeNull();
    expect(resolveTabFilePaths('', 'F:\\Repo')).toBeNull();
    expect(resolveTabFilePaths('   ', 'F:\\Repo')).toBeNull();

    const winAbs = resolveTabFilePaths('f:/repo/src/Docs/Guide.md', 'F:\\Repo\\');
    expect(winAbs).toEqual({
      absolutePath: 'f:/repo/src/Docs/Guide.md',
      relativePath: 'src/Docs/Guide.md',
    });

    const winRel = resolveTabFilePaths('src/app.ts', 'F:\\Repo');
    expect(winRel).toEqual({
      absolutePath: 'F:\\Repo\\src\\app.ts',
      relativePath: 'src/app.ts',
    });
  });

  it('Windows 同路径不同大小写与斜杠风格命中同一脏缓冲', () => {
    expect(normalizeEditorPathKey('F:\\Work\\Docs\\README.md', false)).toBe(
      normalizeEditorPathKey('f:/work/docs/readme.md', false),
    );
    // 非 Windows POSIX 绝对路径在显式区分大小写模式下不误合并
    expect(normalizeEditorPathKey('/home/user/Readme.md', false)).not.toBe(
      normalizeEditorPathKey('/home/user/readme.md', false),
    );

    rememberDirtyBuffer('sess_1', 'F:\\Work\\Docs\\README.md', {
      baseline: 'old',
      baselineHash: 'h1',
      text: 'edited-draft',
    });
    const hit = getCachedBuffer('sess_1', 'f:/work/docs/readme.md');
    expect(hit?.text).toBe('edited-draft');
    expect(hit?.baselineHash).toBe('h1');

    dropCachedBuffer('sess_1', 'F:/WORK/DOCS/README.MD');
    expect(getCachedBuffer('sess_1', 'F:\\Work\\Docs\\README.md')).toBeNull();
  });

  it('ArchiveManagerPane 批量还原与批量永删按 200 条自动分片并触发刷新', async () => {
    const ids = Array.from({ length: 250 }, (_, i) => `s_${i}`);
    const restoreCalls: number[] = [];
    const purgeCalls: number[] = [];
    const onChanged = vi.fn();

    const restored = await batchRestoreDeletedSessions(
      {
        batchRestoreSessions: async ({ sessionIds }) => {
          restoreCalls.push(sessionIds.length);
          return { updatedIds: sessionIds, skippedMissingIds: [], failedIds: [] };
        },
      },
      [...ids, 's_0'],
      onChanged,
    );
    expect(restoreCalls).toEqual([200, 50]);
    expect(restored).toHaveLength(250);

    const purged = await batchPurgeDeletedSessions(
      {
        batchPurgeSessions: async ({ sessionIds }) => {
          purgeCalls.push(sessionIds.length);
          return { updatedIds: sessionIds, skippedRunningIds: [], skippedMissingIds: [], failedIds: [] };
        },
      },
      ids,
      onChanged,
    );
    expect(purgeCalls).toEqual([200, 50]);
    expect(purged).toHaveLength(250);
    expect(onChanged).toHaveBeenCalledTimes(2);
  });

  it('批量永删要求宿主校验废纸篓状态，即使旧桥接仍提供单条永删', async () => {
    const deleteSession = vi.fn(async () => ({ deleted: true, permanent: true }));
    const legacyBridge = { deleteSession };
    await expect(batchPurgeDeletedSessions(legacyBridge, ['restored-elsewhere'])).rejects.toThrow();
    expect(deleteSession).not.toHaveBeenCalled();
  });
});
