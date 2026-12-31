import { describe, expect, it } from 'vitest';
import timelineListSource from '../../src/renderer/src/components/chat/TimelineList.tsx?raw';
import {
  computeRailPreviewPosition,
  formatTimelinePreviewText,
  resolveActiveNavMessageId,
  resolveTickIndexFromPointerY,
} from '../../src/renderer/src/components/chat/timeline-rail-model';

const stripComments = (text: string): string =>
  text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

describe('会话右侧刻度轨模型与预览清洗（timeline-rail-model）', () => {
  it('resolveTickIndexFromPointerY：精确命中倒数第二根/最后一根/边界，容差外返回 -1', () => {
    // 8 根连续 10px 高刻度（100..180）
    const rects = Array.from({ length: 8 }, (_, idx) => ({
      top: 100 + idx * 10,
      bottom: 110 + idx * 10,
    }));

    expect(resolveTickIndexFromPointerY(100, rects)).toBe(0);
    expect(resolveTickIndexFromPointerY(109.9, rects)).toBe(0);
    // 半开区间 [top, bottom) 保证相邻边界不重叠、不卡在上一根
    expect(resolveTickIndexFromPointerY(160, rects)).toBe(6);
    expect(resolveTickIndexFromPointerY(165, rects)).toBe(6);
    expect(resolveTickIndexFromPointerY(169.9, rects)).toBe(6);
    expect(resolveTickIndexFromPointerY(170, rects)).toBe(7);
    expect(resolveTickIndexFromPointerY(179.9, rects)).toBe(7);

    // 上下缘 12px 容差内吸附最近刻度，超出即失焦
    expect(resolveTickIndexFromPointerY(92, rects)).toBe(0);
    expect(resolveTickIndexFromPointerY(188, rects)).toBe(7);
    expect(resolveTickIndexFromPointerY(87, rects)).toBe(-1);
    expect(resolveTickIndexFromPointerY(193, rects)).toBe(-1);
    expect(resolveTickIndexFromPointerY(120, [])).toBe(-1);
    expect(resolveTickIndexFromPointerY(Number.NaN, rects)).toBe(-1);

    // 超长会话轨道滚到中段：不可见的 null 裁切项必须跳过，同时保留可见项原始索引
    const clipped = [null, null, { top: 120, bottom: 130 }, { top: 130, bottom: 140 }, null];
    expect(resolveTickIndexFromPointerY(115, clipped)).toBe(2);
    expect(resolveTickIndexFromPointerY(125, clipped)).toBe(2);
    expect(resolveTickIndexFromPointerY(144, clipped)).toBe(3);
    expect(resolveTickIndexFromPointerY(105, clipped)).toBe(-1);
    expect(resolveTickIndexFromPointerY(105, [null, null])).toBe(-1);
  });

  it('computeRailPreviewPosition：贴近 48px 轨道左侧居中于当前刻度并钳位视口边界', () => {
    const mid = computeRailPreviewPosition({
      tickTop: 395,
      tickBottom: 405,
      railLeft: 1152,
      cardWidth: 320,
      cardHeight: 100,
      viewportWidth: 1200,
      viewportHeight: 800,
    });
    expect(mid).toEqual({ left: 730, top: 350 });

    const topClamped = computeRailPreviewPosition({
      tickTop: 10,
      tickBottom: 20,
      railLeft: 1152,
      cardWidth: 320,
      cardHeight: 120,
      viewportWidth: 1200,
      viewportHeight: 800,
    });
    expect(topClamped.top).toBe(52);

    const bottomClamped = computeRailPreviewPosition({
      tickTop: 770,
      tickBottom: 780,
      railLeft: 1152,
      cardWidth: 320,
      cardHeight: 120,
      viewportWidth: 1200,
      viewportHeight: 800,
    });
    expect(bottomClamped.top).toBe(668);
  });

  it('formatTimelinePreviewText：剥除 dsh-ui 围栏与 Markdown 标记并保留下划线标识符', () => {
    const mixed = [
      '没有。普通子代理（task / subagent）我**根本没有这个工具**。',
      '可用工具包括 `ask_user_question` 与 `team_wait`，详见 [工具清单](https://example.com)。',
      '```dsh-ui',
      '{"type":"card","title":"工具清单"}',
      '```',
    ].join('\n');
    const preview = formatTimelinePreviewText(mixed, 160);
    expect(preview).not.toContain('**');
    expect(preview).not.toContain('```');
    expect(preview).not.toContain('dsh-ui');
    expect(preview).toContain('根本没有这个工具');
    expect(preview).toContain('ask_user_question');
    expect(preview).toContain('team_wait');
    expect(preview).toContain('工具清单');
    expect(preview).not.toContain('https://example.com');

    // 未闭合流式 dsh-ui 围栏同样不得渗入预览
    const streaming = '我当前能看到的工具就这些：\n```dsh-ui\n{"type":"table"';
    const streamPreview = formatTimelinePreviewText(streaming, 160);
    expect(streamPreview).toBe('我当前能看到的工具就这些：');

    // 纯交互卡片回答给出清晰中文兜底
    const genuiOnly = '<dsh-ui>\n{"type":"card","title":"状态"}\n</dsh-ui>';
    expect(formatTimelinePreviewText(genuiOnly, 160, { emptyGenuiFallback: '包含交互视图' })).toBe(
      '包含交互视图',
    );

    // 标题、引用与列表前缀剥离，同时保留正文斜体边界处理
    const rich = '## 总结\n> 重点提示：查看 _关键_ 结论\n- 第一项\n1. 第二项';
    expect(formatTimelinePreviewText(rich, 160)).toBe('总结 重点提示：查看 关键 结论 第一项 第二项');
  });

  it('resolveActiveNavMessageId：滚到底部直接锚定末条，中段按 30% 视口阈值判定', () => {
    const ids = ['m1', 'm2', 'm3'];
    // 短末轮：m3 顶部仍在容器 65% 位置（大于 30% 阈值 240），但滚动条已贴底
    const bottomActive = resolveActiveNavMessageId({
      navMessageIds: ids,
      itemTops: new Map([
        ['m1', -400],
        ['m2', 120],
        ['m3', 520],
      ]),
      containerTop: 60,
      containerClientHeight: 600,
      scrollTop: 500,
      scrollHeight: 1100,
    });
    expect(bottomActive).toBe('m3');

    // 中段阅读：阈值 60 + 600 * 0.3 = 240
    const midActive = resolveActiveNavMessageId({
      navMessageIds: ids,
      itemTops: new Map([
        ['m1', -200],
        ['m2', 200],
        ['m3', 520],
      ]),
      containerTop: 60,
      containerClientHeight: 600,
      scrollTop: 200,
      scrollHeight: 1100,
    });
    expect(midActive).toBe('m2');

    expect(
      resolveActiveNavMessageId({
        navMessageIds: [],
        itemTops: new Map(),
        containerTop: 0,
        containerClientHeight: 600,
        scrollTop: 0,
        scrollHeight: 600,
      }),
    ).toBeNull();
  });

  it('TimelineList 源码门禁：单一无阻塞预览浮卡 + 整轨指针追踪 + 固定像素尺寸', () => {
    const src = stripComments(timelineListSource);
    expect(src).toContain('data-rail-preview-index={railFocusIndex}');
    expect(src).toContain('pointer-events-none fixed');
    expect(src).toContain('onPointerMove={(e) => updateHoverFromPointer(e.clientY)}');
    expect(src).toContain('w-[48px] h-[10px]');
    expect(src).toContain('w-[12px] h-[2px]');
    expect(src).not.toContain('<Tooltip');
    expect(src).not.toContain('TooltipProvider');
  });
});
