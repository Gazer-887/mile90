import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

describe('Stage 3 渲染与主进程修复静态门禁', () => {
  it('D-01/D-03/D-04/D-05 与独立窗/多窗销毁修复仍保持接线', () => {
    const rendererRoot = path.resolve(process.cwd(), 'src', 'renderer', 'src');
    const composerSrc = fs.readFileSync(
      path.join(rendererRoot, 'components', 'chat', 'Composer.tsx'),
      'utf8',
    );
    expect(composerSrc).toContain('inlineSelectionRef.current?.getSelection?.()');
    expect(composerSrc).toContain('restoreDraft(draftSnapshot, attachmentSnapshot)');
    expect(composerSrc).toContain('!queueing');
    expect(composerSrc).toContain('turnStartedDuringSendRef');

    const genuiHostSrc = fs.readFileSync(
      path.join(rendererRoot, 'components', 'genui', 'GenuiPanelHost.tsx'),
      'utf8',
    );
    expect(genuiHostSrc).toContain("contentRef !== '' && last !== undefined && last.append !== true");

    const detachedSrc = fs.readFileSync(
      path.join(rendererRoot, 'components', 'workbench', 'DetachedWorkbenchWindow.tsx'),
      'utf8',
    );
    expect(detachedSrc).toContain('useLayoutEffect');
    expect(detachedSrc).toContain('root.dataset.theme = initialThemeAttr;');
    expect(detachedSrc).toContain("params.get('theme')");

    const appSrc = fs.readFileSync(path.join(rendererRoot, 'hooks/useSessionController.ts'), 'utf8');
    const sendSource = fs.readFileSync(path.join(rendererRoot, 'hooks/useComposerPipeline.ts'), 'utf8');
    expect(sendSource).toContain('setLivePendingInitialDraftSeed');
    expect(appSrc).toContain('reconcilePendingInitialDraft');
    expect(appSrc).toContain("event.type === 'turn.started'");
    const recovery = fs.readFileSync(path.join(rendererRoot, 'services', 'initial-send-recovery.ts'), 'utf8');
    expect(recovery).toContain('currentDraft === seed');

    const registrySrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src', 'main', 'window-registry.ts'),
      'utf8',
    );
    expect(registrySrc).toContain('if (!this.detached.has(windowId) || win.isDestroyed()) return;');
    expect(registrySrc).toContain('getInitialThemeQuery');

    const appCss = fs.readFileSync(path.join(rendererRoot, 'styles', 'app.css'), 'utf8');
    expect(appCss).toContain("font-family: 'HuaxinSloganArt'");
    expect(appCss).toContain('slogan-zhimangxing.woff2');
    expect(fs.existsSync(path.join(rendererRoot, 'assets', 'brand', 'slogan-zhimangxing.woff2'))).toBe(true);
  });
});
