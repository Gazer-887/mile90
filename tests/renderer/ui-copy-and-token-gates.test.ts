import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';

const root = 'src/renderer/src';
const sources = readdirSync(root, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile() && /\.(?:tsx?|css)$/.test(entry.name))
  .map((entry) => {
    const path = join(entry.parentPath, entry.name);
    return { path, text: readFileSync(path, 'utf8') };
  });

it('渲染层引用的主题变量已定义，强调色控件使用配套前景', () => {
  expect(sources.length).toBeGreaterThan(100);
  const declared = new Set(sources.flatMap(({ text }) =>
    [...text.matchAll(/(?:setProperty\(\s*['"])?(--[\w-]+)(?:\s*:|['"]\s*[:,])/g)].map((match) => match[1]),
  ));
  const missing = sources.flatMap(({ path, text }) =>
    [...text.matchAll(/var\(\s*(--[\w-]+)\s*\)/g)]
      .filter(([, token]) => !token.startsWith('--radix-') && !declared.has(token))
      .map(([, token]) => `${relative(root, path)}: ${token}`),
  );
  expect([...new Set(missing)]).toEqual([]);
  expect(readFileSync(join(root, 'components/settings/ScopeFilterDropdown.tsx'), 'utf8'))
    .toContain('bg-[var(--accent)] text-[var(--accent-fg)]');
});

it('全站不再保留瓷釉与半透明淡彩按键类', () => {
  const forbidden = sources.filter(({ text }) => text.includes('control-porcelain') || text.includes('control-tinted'));
  expect(forbidden.map(({ path }) => relative(root, path))).toEqual([]);
});

it('界面字符串不暴露里程碑编号', () => {
  expect(sources.filter(({ path }) => path.endsWith('.tsx')).length).toBeGreaterThan(50);
  const leaked: string[] = [];
  for (const { path, text } of sources) {
    if (path.endsWith('.css')) continue;
    const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
    function visit(node: ts.Node): void {
      if (ts.isJsxText(node) || ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) {
        if (/\bM(?:7|8|12)(?![\w.])/.test(node.text) && !/^\s*M[\d.-]+[\s,]+[-.\d]/.test(node.text)) {
          leaked.push(`${relative(root, path)}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`);
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  expect(leaked).toEqual([]);
});
