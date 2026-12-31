import React from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { ErrorBoundary } from '../../src/renderer/src/components/common/ErrorBoundary';
import { Button } from '../../src/renderer/src/components/ui/Button';
import { findElementNode } from './_helpers/headless-react-harness';

/**
 * 错误边界（2026-11-19 新增）。
 *
 * 为什么要有这一层：域 6 核实确认全仓零 ErrorBoundary，React 19 里任一组件抛错
 * 会让整棵树卸载 → 用户看到全白窗口。这里验证两个关键行为：
 * ① 正常时原样渲染子树；② 抓住错误后给可读降级 UI + 重试入口，不是白屏。
 *
 * 用 SSR 无法触发 componentDidCatch（服务端不跑生命周期），所以这里直接
 * 验证 getDerivedStateFromError 的静态契约与降级 UI 的渲染结果。
 */
describe('ErrorBoundary', () => {
  it('无错误时原样渲染子树', () => {
    const html = renderToString(
      <ErrorBoundary region="主会话">
        <div>正常内容</div>
      </ErrorBoundary>,
    );
    expect(html).toContain('正常内容');
    expect(html).not.toContain('出错了');
  });

  it('getDerivedStateFromError 把错误存入 state（静态契约）', () => {
    const error = new Error('组件炸了');
    const next = ErrorBoundary.getDerivedStateFromError(error);
    expect(next.error).toBe(error);
  });

  it('出错时渲染可读降级 UI，含区域名、原因与重试', () => {
    // 直接构造出错状态渲染（等价于 componentDidCatch 之后的 state）。
    const boundary = new ErrorBoundary({ region: '主会话', children: null });
    boundary.state = { error: new Error('某个组件抛错') };
    const html = renderToString(boundary.render() as React.ReactElement);
    expect(html).toContain('主会话出错了');
    expect(html).toContain('某个组件抛错');
    expect(html).toContain('重试');
    // 必须明说其余界面可用，避免用户以为整个应用挂了。
    expect(html).toContain('role="alert"');
  });

  it('剪贴板确认写入后才报告成功，拒绝后可重试', async () => {
    let finishWrite!: () => void;
    const writeText = vi.fn()
      .mockImplementationOnce(() => new Promise<void>((resolve) => { finishWrite = resolve; }))
      .mockRejectedValueOnce(new Error('Clipboard unavailable'));
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const boundary = new ErrorBoundary({ getPendingDraft: () => 'unsent', children: null });
    const error = new Error('Render failed');
    boundary.state = { error };
    vi.spyOn(boundary, 'setState').mockImplementation((next) => {
      if (typeof next !== 'function') boundary.state = { ...boundary.state, ...next };
    });
    try {
      const fallback = boundary.render() as React.ReactElement<{
        render: (translate: (key: string) => string) => React.ReactNode;
      }>;
      const copy = () => {
        const view = fallback.props.render((key) => key);
        const button = findElementNode(view, (el) => el.type === Button &&
          renderToString(el).includes('workbench.boundaryCopyDraft'));
        expect(button).not.toBeNull();
        return (button!.props.onClick as () => Promise<void>)();
      };
      const pending = copy();
      expect(writeText).toHaveBeenCalledWith('unsent');
      expect(boundary.state.draftCopied).not.toBe(true);
      finishWrite();
      await pending;
      expect(boundary.state.draftCopied).toBe(true);
      boundary.state = { error };
      await copy();
      expect(boundary.state.draftCopied).not.toBe(true);
      expect(renderToString(boundary.render() as React.ReactElement)).toContain('复制失败');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
