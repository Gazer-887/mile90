import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

describe('渲染层静态门禁仍然成立', () => {
  it('主输入台与支线输入台可访问名称不同名，屏幕阅读器可区分', () => {
    const root = path.resolve(process.cwd(), 'src', 'renderer', 'src', 'components', 'chat');
    const editor = fs.readFileSync(path.join(root, 'inline-markdown-editor.ts'), 'utf8');
    const input = fs.readFileSync(path.join(root, 'InlineMarkdownInput.tsx'), 'utf8');
    const composer = fs.readFileSync(path.join(root, 'Composer.tsx'), 'utf8');
    const side = fs.readFileSync(path.join(root, 'SideConversationPanel.tsx'), 'utf8');
    // 名称可被调用方覆盖，且缺省仍是主输入台名称。
    expect(editor).toContain("'aria-label': ariaLabel ?? t('chat.editorMessageInput')");
    expect(editor).toContain('ariaLabel?: string');
    // 三层透传缺一层，侧栏就会退回默认名，与主输入台同名。
    expect(input).toContain('ariaLabel,');
    expect(composer).toContain('ariaLabel={ariaLabel}');
    expect(side).toContain("ariaLabel={t('chat.sideComposerLabel')}");
    expect(side).not.toContain("ariaLabel={t('chat.editorMessageInput')}");
  });

  it('新增渲染文件不引入 HTML 注入面', () => {
    const root = path.resolve(process.cwd(), 'src', 'renderer', 'src');
    const targets = [
      path.join(root, 'components', 'common', 'SafeTextRenderer.tsx'),
      path.join(root, 'components', 'common', 'markdown-parse.ts'),
      path.join(root, 'components', 'chat', 'Composer.tsx'),
      path.join(root, 'components', 'chat', 'ComposerAttachments.tsx'),
      path.join(root, 'components', 'chat', 'ComposerWorkBar.tsx'),
      path.join(root, 'components', 'chat', 'composer-model.ts'),
      path.join(root, 'services', 'composer-host.ts'),
    ];
    for (const file of targets) {
      const raw = fs.readFileSync(file, 'utf8');
      const codeOnly = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
      expect(codeOnly, file).not.toMatch(/\binnerHTML\b/);
      expect(codeOnly, file).not.toContain('dangerouslySetInnerHTML');
      expect(codeOnly, file).not.toMatch(/\beval\s*\(/);
      expect(raw, file).not.toMatch(/F:[\\/]/i);
      // 字号必须带 length: 前缀（项目令牌约定）
      expect(raw, file).not.toMatch(/text-\[var\(--fs-/);
    }
  });

  it('输入台按容器宽度分为完整、中等与图标三档', () => {
    const appCss = fs.readFileSync(
      path.resolve(process.cwd(), 'src', 'renderer', 'src', 'styles', 'app.css'),
      'utf8',
    );
    const matches = appCss.match(/@container composer \([^)]*\)/g) ?? [];
    expect(matches).toEqual(['@container composer (width <= 520px)', '@container composer (width < 360px)']);
  });

  it('输入台不再使用原生 textarea（就地渲染编辑器接管，T-15）', () => {
    const appCss = fs.readFileSync(
      path.resolve(process.cwd(), 'src', 'renderer', 'src', 'styles', 'app.css'),
      'utf8',
    );
    // 全局 textarea 仍禁 resize（其它地方可能还有原生输入框）
    expect(appCss).toMatch(/textarea\s*\{[^}]*resize:\s*none/);
    const composer = fs.readFileSync(
      path.resolve(process.cwd(), 'src', 'renderer', 'src', 'components', 'chat', 'Composer.tsx'),
      'utf8',
    );
    // 输入区已换成 ProseMirror 就地渲染：不应再出现原生 textarea 作为输入框
    expect(composer).toContain('InlineMarkdownInput');
    expect(composer).not.toMatch(/<textarea\s/);
    // 常驻的「编辑 / 预览」切换与那句注释都必须消失
    expect(composer).not.toContain('预览将按 Markdown 渲染');
    expect(composer).not.toContain("setView('preview')");
  });

  it('极速（完全访问）切换直接生效，不弹阻断式二次确认框（G1 回归）', () => {
    const composer = fs.readFileSync(
      path.resolve(process.cwd(), 'src', 'renderer', 'src', 'components', 'chat', 'Composer.tsx'),
      'utf8',
    );
    expect(composer).not.toContain('尚未开放 Agent 命令执行');
    expect(composer).not.toContain('删除工具当前未开放');
    expect(composer).not.toContain('fullConfirmOpen');
    expect(composer).toContain('onPermissionModeChange(mode)');
  });

  it('输入台异步编辑器不会丢掉初始化期间的外部清空（D2 回归）', () => {
    // 编辑器是动态 import 异步创建的；清空/切换草稿若在建好之前到达，
    // 必须记进 pending 并在创建完成后补同步，否则 DOM 会残留旧草稿。
    const input = fs.readFileSync(
      path.resolve(
        process.cwd(),
        'src',
        'renderer',
        'src',
        'components',
        'chat',
        'InlineMarkdownInput.tsx',
      ),
      'utf8',
    );
    expect(input).toContain('pendingValueRef');
    expect(input).toContain('initialMarkdown: valueRef.current');
    expect(input).toContain('editor.getMarkdown() !== pending');
    expect(input).toContain('pendingValueRef.current = value');
    // D1 根因：编辑器只创建一次，键处理器必须每次走 ref 取最新闭包，
    // 否则回车永远用首帧的 draft/providers/发送状态（有文字也发不出去）。
    expect(input).toContain('onKeyDownRef');
    expect(input).toContain('onKeyDown: (event) => onKeyDownRef.current(event)');
  });
});

describe('刻度导航形态门禁（U-03，2026-11-19）', () => {
  const timeline = () => fs.readFileSync(
    path.resolve(process.cwd(), 'src', 'renderer', 'src', 'components', 'chat', 'TimelineList.tsx'),
    'utf8',
  );

  it('刻度是短横线而不是水滴圆点', () => {
    const src = timeline();
    // 可见条：w-3 h-0.5 rounded-full origin-right（2×12px 短横线，向左侧展开）
    expect(src).toContain('rounded-full origin-right');
    expect(src).not.toContain('h-[8px] rounded-full transition');
  });

  it('焦点用分段四档，不再用连续包络', () => {
    const src = timeline();
    expect(src).toContain('segmentScale');
    expect(src).toContain('2.6');
    // 旧的 44px 半径连续包络必须不存在
    expect(src).not.toMatch(/proximity\s*\*/);
    expect(src).not.toContain('/ 44');
  });

  it('显隐按容器查询 864px，不看视口断点', () => {
    const css = fs.readFileSync(
      path.resolve(process.cwd(), 'src', 'renderer', 'src', 'styles', 'app.css'),
      'utf8',
    );
    expect(css).toMatch(/@container \(min-width: 864px\)/);
    expect(css).toContain('.conversation-rail-host');
    // 刻度不再用视口断点类
    expect(timeline()).not.toContain('nav\n            className="hidden sm:flex');
  });
});

describe('会话内搜索门禁（B-5，2026-11-19）', () => {
  const findBar = () =>
    fs.readFileSync(
      path.resolve(process.cwd(), 'src', 'renderer', 'src', 'components', 'chat', 'FindBar.tsx'),
      'utf8',
    );

  it('双范围存在：消息与文件变更', () => {
    const src = findBar();
    expect(src).toContain("'conversation'");
    expect(src).toContain("'changes'");
    // 两个范围各有独立占位与空态文案（不是换标签而已）
    expect(src).toContain("t('chat.findMessagesPlaceholder')");
    expect(src).toContain("t('chat.findChangesPlaceholder')");
    expect(src).toContain("t('chat.findMessagesEmpty')");
    expect(src).toContain("t('chat.findChangesEmpty')");
  });

  it('引用胶囊宽度跟随容器收缩，窄窗与侧栏分屏下不挤破输入台', () => {
    const editor = fs.readFileSync(
      path.resolve(process.cwd(), 'src/renderer/src/components/chat/inline-markdown-editor.ts'),
      'utf8',
    );
    // 胶囊两侧各有 2px 外边距，窄窗须从可用宽度中预留这 4px。
    expect(editor).toContain("chip.style.maxWidth = 'min(calc(100% - 4px), 240px)'");
    expect(editor).toContain('max-w-full');
    expect(editor).not.toContain('max-w-[240px]');
    // 标签要能被压缩，否则 truncate 不生效、× 会被顶出去。
    expect(editor).toContain('quote-chip-label truncate min-w-0');
  });

  it('内部输入消息不参与搜索', () => {
    // 界面合成的消息用户看不见，搜到只会困惑
    expect(findBar()).toContain("message.visibility === 'internal'");
  });

  it('上一个/下一个/范围切换/关闭四个入口齐全', () => {
    const src = findBar();
    for (const key of ['findPrevious', 'findNext', 'findSwitchScope', 'findClose']) {
      expect(src).toContain(`t('chat.${key}')`);
    }
  });

  it('会话内查找经统一快捷键引擎接线，且不抢编辑器焦点', () => {
    // M10 后 Ctrl+F 不再是散落的 window 监听，而是注册表里的 session.find 动作；
    // 编辑器/终端让位由引擎的输入上下文统一裁决。
    const engine = fs.readFileSync(
      path.resolve(process.cwd(), 'src/renderer/src/services/shortcut-engine.ts'),
      'utf8',
    );
    expect(engine).toContain('.monaco-editor, .xterm, .inline-markdown-editor');
    const desktop = fs.readFileSync(
      path.resolve(process.cwd(), 'src/renderer/src/hooks/useDesktopCommands.ts'),
      'utf8',
    );
    expect(desktop).toMatch(/actions\['session\.find'\]\s*=\s*\(\)\s*=>\s*\{\s*setFindOpen\(true\);/);
    expect(desktop).toContain("[data-find-bar=\"true\"]");
    expect(desktop).toContain('useShortcutEngine(');
  });
});
