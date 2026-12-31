import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

/**
 * 输入台 Enter 键位契约（静态门禁）。
 *
 * 为什么用静态断言而不是渲染测试：ProseMirror 的键盘处理依赖真实 DOM 事件与
 * 浏览器组合态，jsdom 里跑不出可信结果。这里钉住「谁负责 Enter」这件事本身——
 * 曾经因为 baseKeymap 先吃掉 Enter，导致点发送键可用、按回车没反应。
 */
describe('输入台 Enter 键位契约', () => {
  const editorSource = fs.readFileSync(
    path.resolve(
      process.cwd(),
      'src',
      'renderer',
      'src',
      'components',
      'chat',
      'inline-markdown-editor.ts',
    ),
    'utf8',
  );

  it('baseKeymap 不再接管 Enter（否则视图级钩子轮不到）', () => {
    expect(editorSource).toContain("key !== 'Enter'");
    expect(editorSource).toContain("key !== 'Shift-Enter'");
  });

  it('视图级 handleKeyDown 先问调用方，Shift+Enter 保留换行', () => {
    // Enter 分支必须先调用 options.onKeyDown（发送），再回退到分段。
    const enterBlock = editorSource.slice(
      editorSource.indexOf("if (event.key === 'Enter')"),
      editorSource.indexOf('return options.onKeyDown(event);'),
    );
    expect(enterBlock).toContain('event.shiftKey');
    expect(enterBlock).toContain('options.onKeyDown(event)');
    expect(enterBlock.indexOf('options.onKeyDown(event)')).toBeLessThan(
      enterBlock.lastIndexOf('splitBlock'),
    );
  });

  it('组合态不抢 Enter（输入法上屏不触发发送）', () => {
    expect(editorSource).toContain('event.isComposing');
  });

  it('D1：发不出去时不接管 Enter，先判可发再 preventDefault', () => {
    const composerSource = fs.readFileSync(
      path.resolve(
        process.cwd(),
        'src',
        'renderer',
        'src',
        'components',
        'chat',
        'Composer.tsx',
      ),
      'utf8',
    );
    const enterStart = composerSource.indexOf("if (native.key === 'Enter' && !native.shiftKey)");
    expect(enterStart).toBeGreaterThan(-1);
    // 取该分支前后一段，避免误读其它 preventDefault。分支开头另有「首发待受理锁」会主动消费 Enter，
    // 因此窗口需覆盖到其后的可发判定；并只在「非运行态」子分支内比较顺序。
    const branch = composerSource.slice(enterStart, enterStart + 2400);
    // 首发待受理锁命中时消费普通 Enter，阻止默认换行递增修订号解锁导致连按两次重复提交。
    // 必须是该分支的真实判定条件（不能被 false && 之类短路），且命中后立即 preventDefault 并 return true。
    const guardBlock = branch.slice(
      branch.indexOf('if (isSubmitBlockedByGuard(packedEnterText, hasAttachments))'),
    );
    expect(branch).toContain('if (isSubmitBlockedByGuard(packedEnterText, hasAttachments)) {');
    const guardBody = guardBlock.slice(0, guardBlock.indexOf('}') + 1);
    expect(guardBody).toContain('native.preventDefault();');
    expect(guardBody).toContain('return true;');
    const notRunningIdx = branch.indexOf('if (!isRunning)');
    expect(notRunningIdx).toBeGreaterThan(-1);
    const idleBranch = branch.slice(notRunningIdx);
    const canSendIdx = idleBranch.indexOf('canSendComposer');
    const preventIdx = idleBranch.indexOf('native.preventDefault()');
    expect(canSendIdx).toBeGreaterThan(-1);
    expect(preventIdx).toBeGreaterThan(canSendIdx);
    expect(idleBranch).toContain('if (!enterSendable) return false;');
    // 空串回退必须用纯函数，不能用 ?? 直接兜
    expect(branch).toContain('resolveComposerEnterText');
  });
});
it('正文可选，按钮、页脚及拖动期间禁选', () => {
  const css = fs.readFileSync('src/renderer/src/styles/app.css', 'utf8');
  expect(css).toMatch(/\.select-text,[^{]*\{[^}]*user-select:\s*text/);
  expect(css).toMatch(/:where\(\.select-text, \[data-message-selectable="true"\]\) button\s*\{\s*user-select: none/);
  expect(css).toMatch(/html\[data-dragging="true"\] \*\s*\{\s*user-select: none !important/);
  expect(css).toMatch(/\.long-text-chip-popover-footer\s*\{[^}]*user-select: none/);
});
