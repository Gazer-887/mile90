import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * 只镜像测试用到的页签字段：本测试属于 node 侧工程，不能把渲染层类型引入编译范围
 * （渲染层类型归 tsconfig.web.json）。
 */
interface TestTab {
  id: string;
  kind: 'menu' | 'explorer' | 'changes' | 'terminal' | 'editor';
  title: string;
  pane: 'primary' | 'secondary';
  selectedFilePath?: string | null;
  sessionId?: string | null;
}

const MODULE_URL = pathToFileURL(
  path.resolve(
    process.cwd(),
    'src',
    'renderer',
    'src',
    'components',
    'workbench',
    'editor-tabs.ts',
  ),
).href;

type EditorTabsModule = {
  findEditorTab: (
    tabs: readonly TestTab[],
    pane: 'primary' | 'secondary',
    ownerSessionId: string | null,
  ) => TestTab | null;
  resolveEditorTabTarget: (
    tabs: readonly TestTab[],
    pane: 'primary' | 'secondary',
    ownerSessionId: string | null,
    makeId: () => string,
  ) => { tabId: string; existing: boolean };
  editorTabTitle: (filePath: string) => string;
  shouldBumpOpenNonce: (
    tab: TestTab | null,
    filePath: string,
    ownerSessionId: string | null,
  ) => boolean;
};

async function loadModule(): Promise<EditorTabsModule> {
  return (await import(/* @vite-ignore */ MODULE_URL)) as EditorTabsModule;
}

function tab(overrides: Partial<TestTab>): TestTab {
  return {
    id: 'tab_1',
    kind: 'editor',
    title: 'a.ts',
    pane: 'primary',
    selectedFilePath: null,
    ...overrides,
  };
}

describe('editor tab addressing (panel-level multi-file)', () => {
  it('reuses one editor tab per pane + session owner instead of one tab per file', async () => {
    const mod = await loadModule();
    const tabs = [tab({ id: 'tab_editor', selectedFilePath: '/ws/a.ts' })];

    const found = mod.findEditorTab(tabs, 'primary', null);
    expect(found?.id).toBe('tab_editor');

    // 打开第二个文件仍然落到同一个页签：多文件由面板内部承载。
    const target = mod.resolveEditorTabTarget(tabs, 'primary', null, () => 'tab_new');
    expect(target).toEqual({ tabId: 'tab_editor', existing: true });
  });

  it('keeps side-session files in their own tab so read/save ownership stays correct', async () => {
    const mod = await loadModule();
    const tabs = [tab({ id: 'tab_main', sessionId: null })];
    const target = mod.resolveEditorTabTarget(tabs, 'primary', 'sess_side', () => 'tab_side');
    expect(target).toEqual({ tabId: 'tab_side', existing: false });

    const merged = [...tabs, tab({ id: 'tab_side', sessionId: 'sess_side' })];
    expect(mod.findEditorTab(merged, 'primary', 'sess_side')?.id).toBe('tab_side');
    expect(mod.findEditorTab(merged, 'primary', null)?.id).toBe('tab_main');
  });

  it('never reuses a tab from the other pane', async () => {
    const mod = await loadModule();
    const tabs = [tab({ id: 'tab_secondary', pane: 'secondary' })];
    expect(mod.findEditorTab(tabs, 'primary', null)).toBeNull();
    expect(mod.resolveEditorTabTarget(tabs, 'primary', null, () => 'tab_new').existing).toBe(false);
  });

  it('derives the tab title from the file name and falls back to the full path', async () => {
    const mod = await loadModule();
    expect(mod.editorTabTitle('/ws/src/a.ts')).toBe('a.ts');
    expect(mod.editorTabTitle('C:\\ws\\src\\b.tsx')).toBe('b.tsx');
    expect(mod.editorTabTitle('trailing/')).toBe('trailing/');
  });

  it('bumps the open nonce when the same path is requested again on the same tab', async () => {
    const mod = await loadModule();
    const sameTab = tab({ selectedFilePath: '/ws/a.ts' });
    // 同一页签、同一路径：props 不变，必须靠 nonce 才能让面板把焦点带回该文件。
    expect(mod.shouldBumpOpenNonce(sameTab, '/ws/a.ts', null)).toBe(true);
    expect(mod.shouldBumpOpenNonce(sameTab, '/ws/b.ts', null)).toBe(false);
    expect(mod.shouldBumpOpenNonce(null, '/ws/a.ts', null)).toBe(true);
    expect(mod.shouldBumpOpenNonce(sameTab, '/ws/a.ts', 'sess_side')).toBe(true);
  });
});
