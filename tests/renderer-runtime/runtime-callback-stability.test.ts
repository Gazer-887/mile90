import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import themeSource from '../../src/renderer/src/hooks/useThemeAndWindowSync.ts?raw';
import editorSource from '../../src/renderer/src/components/chat/InlineMarkdownInput.tsx?raw';
import teamSource from '../../src/renderer/src/components/team/team-store.ts?raw';

function parseSource(file: string, source: string): ts.SourceFile {
  return ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
}

function findCall(source: ts.SourceFile, name: string, contains: string): ts.CallExpression {
  const calls: ts.CallExpression[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && node.expression.getText(source) === name && node.getText(source).includes(contains)) {
      calls.push(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  expect(calls, `应定位到 ${source.fileName} 中唯一 ${name} 调用`).toHaveLength(1);
  return calls[0]!;
}

describe('高频渲染入口的回调与生命周期', () => {
  it('团队快照订阅和读取回调只随会话标识变化', () => {
    const source = parseSource('team-store.ts', teamSource);
    const subscribe = findCall(source, 'useCallback', 'subscribeTeamSnapshot(');
    const snapshot = findCall(source, 'useCallback', 'getTeamSnapshot(');
    expect(subscribe.arguments[1]?.getText(source)).toBe('[sid]');
    expect(snapshot.arguments[1]?.getText(source)).toBe('[sid]');
    const consumer = findCall(source, 'useSyncExternalStore', 'getSnapshot');
    expect(consumer.arguments.map((arg) => arg.getText(source))).toEqual(['subscribe', 'getSnapshot', 'getSnapshot']);
  });

  it('原生标题栏配色在主题效果中取消上一次帧回调', () => {
    const source = parseSource('useThemeAndWindowSync.ts', themeSource);
    const effect = findCall(source, 'useEffect', 'setTitleBarOverlayColors');
    const body = effect.arguments[0]!.getText(source);
    const frame = /\b(\w+)\s*=\s*window\.requestAnimationFrame\(syncTitleBarOverlay\);/.exec(body);
    expect(frame).not.toBeNull();
    expect(body).toContain(`window.cancelAnimationFrame(${frame![1]})`);
  });

  it('内联编辑器从引用读取最新回调，重新渲染不按回调重建实例', () => {
    const source = parseSource('InlineMarkdownInput.tsx', editorSource);
    const effect = findCall(source, 'useEffect', 'createInlineEditor');
    expect(effect.arguments[1]?.getText(source)).toBe('[]');
    const initialization = effect.arguments[0]!.getText(source);
    expect(initialization).toContain('onChangeRef.current(markdown)');
    expect(initialization).toContain('onKeyDownRef.current(event)');
    expect(initialization).toContain('editorRef.current?.destroy()');
    expect(source.text).toMatch(/onChangeRef\.current\s*=\s*onChange\s*;/);
    expect(source.text).toMatch(/onKeyDownRef\.current\s*=\s*onKeyDown\s*;/);
  });
});
