import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const EDITOR_PANE = path.resolve(
  process.cwd(),
  'src',
  'renderer',
  'src',
  'components',
  'workbench',
  'EditorPane.tsx',
);

function readSource(): string {
  return fs.readFileSync(EDITOR_PANE, 'utf8');
}

/** 去掉注释后再做断言：注释里提到 monaco 的静态 import 不算违规。 */
function stripComments(raw: string): string {
  return raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
}

describe('editor pane panel-level contracts', () => {
  it('loads Monaco only through dynamic import (main bundle must stay small)', () => {
    const code = stripComments(readSource());
    // 静态 import 会把 Monaco 拖进主包：只允许 `import type` 与动态 import()。
    const staticMonacoImport = /^\s*import\s+(?!type\b)[^;]*from\s+'monaco-editor/m;
    expect(staticMonacoImport.test(code)).toBe(false);
    expect(code).toContain("import('monaco-editor')");
    // worker 也必须走动态 import + ?worker，不能走 CDN/AMD。
    expect(code).toContain('editor.worker?worker');
    expect(code).toContain('MonacoEnvironment');
  });

  it('keeps the diff view read-only and off the editable model', () => {
    const code = stripComments(readSource());
    expect(code).toContain('createDiffEditor');
    expect(code).toContain('readOnly: true');
    expect(code).toContain('originalEditable: false');
    // 差异视图不能把可编辑模型当作左侧原稿：原稿必须是磁盘内容。
    expect(code).toContain('originalAriaLabel');
    expect(code).toContain('modifiedAriaLabel');
  });

  it('gates formatting on the editor action instead of a hardcoded language list', () => {
    const code = stripComments(readSource());
    expect(code).toContain("getAction('editor.action.formatDocument')");
    expect(code).toContain('isSupported()');
    // 不支持时按钮必须禁用，并把原因写进可访问名称与悬停提示。
    expect(code).toContain('const formatDisabled =');
    expect(code).toContain('formatSupported');
    expect(code).toMatch(/<IconButton[^>]*disabled/);
    expect(code).toContain("t('workbench.editorFormatUnsupportedHint')");
  });

  it('gives every icon control an accessible name and hover hint', () => {
    const raw = readSource();
    // IconButton 强制 label（同时写 aria-label 与 title）；本面板的裸 button 必须自带 aria-label。
    const bareButtons = raw.match(/<button[\s\S]*?>/g) ?? [];
    for (const button of bareButtons) {
      expect(button).toMatch(/aria-label=\{?/);
    }
    expect(raw).toContain("label={t('workbench.editorEditView')}");
    expect(raw).toContain("label={t('workbench.editorDiffView')}");
  });

  it('confirms only dirty files before closing and keeps clean files instant', () => {
    const code = stripComments(readSource());
    // 只对脏文件确认，不能对整页签或全部文件一律弹确认。
    expect(code).toMatch(/if\s*\(\s*entry\.dirty\s*\)\s*\{[\s\S]{0,300}setPendingClosePath/);
    expect(code).toContain("t('workbench.shellDiscardAndClose')");
  });

  it('re-reads the disk version when entering the diff view', () => {
    const code = stripComments(readSource());
    // 对比目标必须是磁盘现在的样子，不能只拿打开时的基线充数。
    expect(code).toContain('workbenchReadFileRaw');
    expect(code).toMatch(/viewMode !== 'diff'/);
  });

  it('keeps dirty buffers across unmount so switching sessions does not lose edits', () => {
    const code = stripComments(readSource());
    // Design.md §102 要求切换会话保留编辑缓冲：卸载时必须把脏文字存进模块级缓存。
    expect(code).toContain('rememberDirtyBuffer');
    expect(code).toContain('bufferCache');
    expect(code).toMatch(/MAX_CACHED_BUFFERS/);
  });

  it('does not repeat the workbench tab when only one file is open', () => {
    const code = stripComments(readSource());
    // 单文件时文件名与脏标记已由工作台页签承载，面板内再画一条文件条就是重复信息。
    expect(code).toMatch(/entries\.length > 1/);
  });
});
