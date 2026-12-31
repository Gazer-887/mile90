import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Button } from '../../src/renderer/src/components/ui/Button.js';
import { Badge } from '../../src/renderer/src/components/ui/Badge.js';
import { Chip } from '../../src/renderer/src/components/ui/Chip.js';
import { SegmentedControl } from '../../src/renderer/src/components/ui/SegmentedControl.js';

describe('DS-1 控件物种原语', () => {
  it('中性有框键使用透明细边，危险次级操作是红字 ghost-danger', () => {
    const html = renderToStaticMarkup(<>
      <Button variant="secondary">编辑</Button>
      <Button variant="ghost-danger">移除</Button>
    </>);
    expect(html).toContain('control-secondary');
    expect(html).not.toContain('control-stamp');
    expect(html).toContain('text-[var(--status-danger)]');
    expect(html).not.toContain('control-porcelain');
    expect(html).not.toContain('control-tinted');
  });

  it('钢印禁用保留实底与文字对比，ghost 禁用时降透明度', () => {
    const stamp = renderToStaticMarkup(<Button variant="info" disabled>归档所选</Button>);
    const ghost = renderToStaticMarkup(<Button variant="ghost" disabled>取消</Button>);
    const loading = renderToStaticMarkup(<Button variant="info" loading>派发</Button>);
    expect(stamp).toContain('disabled:opacity-100');
    expect(stamp).toContain('disabled:saturate-50');
    expect(stamp).not.toContain('disabled:opacity-45');
    expect(ghost).toContain('disabled:opacity-45');
    expect(loading).not.toContain('disabled:saturate-50');
  });

  it('芯片选中态用强调色细边，徽章是静态不可点标牌', () => {
    const chip = renderToStaticMarkup(<Chip selected>结论先行</Chip>);
    const badge = renderToStaticMarkup(<Badge>内置命令</Badge>);
    expect(chip).toContain('aria-pressed="true"');
    expect(chip).toContain('border-[var(--accent)]');
    expect(badge).toContain('cursor-default');
    expect(badge).not.toContain('<button');
  });

  it('分段器暴露单选组语义与键盘可达 radios', () => {
    const html = renderToStaticMarkup(
      <SegmentedControl
        ariaLabel="卡片材质"
        value="solid"
        onValueChange={() => undefined}
        options={[
          { value: 'frosted', label: '半透明磨砂' },
          { value: 'solid', label: '不透明实色' },
        ]}
      />,
    );
    expect(html).toContain('role="radiogroup"');
    expect(html.match(/role="radio"/g)).toHaveLength(2);
    expect(html).toContain('aria-checked="true"');
  });

});
