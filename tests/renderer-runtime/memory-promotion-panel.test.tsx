import React from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { MemoryPromotionCandidate } from '../../src/shared/contracts';
import {
  MemoryPromotionConfirmBody,
  MemoryPromotionView,
} from '../../src/renderer/src/components/settings/MemoryPromotionPanel';
import memoryPaneSource from '../../src/renderer/src/components/settings/MemorySettingsPane.tsx?raw';

/** 复盘自生长「建议升格」区（M6-5 第 3 项）：真实渲染断言。 */
const candidate = (patch: Partial<MemoryPromotionCandidate>): MemoryPromotionCandidate => ({
  memoryId: 'mem_1', layer: 'negative', scope: 'project', projectId: 'p', title: '改 SQLite 前先备份',
  summary: '升级 schema 前先复制三件套', hitCount: 4, mergedCount: 0,
  drafts: [
    { kind: 'skill', name: 'a', description: 'b', body: 'c', globs: [], hookEvent: null },
    { kind: 'rule', name: 'a', description: 'b', body: 'c', globs: ['src/**'], hookEvent: null },
    { kind: 'hook', name: 'a', description: 'b', body: 'c', globs: [], hookEvent: 'PreToolUse' },
  ],
  ...patch,
});

describe('建议升格', () => {
  it('列出候选与可用的升格方式；草稿里没有的类型不给按钮', () => {
    const html = renderToString(
      <MemoryPromotionView
        candidates={[candidate({}), candidate({ memoryId: 'mem_2', layer: 'playbook', title: '提交前跑门禁', hitCount: 0, mergedCount: 3,
          drafts: [{ kind: 'skill', name: 'x', description: 'y', body: 'z', globs: [], hookEvent: null }] })]}
        onPick={() => {}}
        onDismiss={() => {}}
      />,
    );
    expect(html).toContain('改 SQLite 前先备份');
    expect(html).toContain('命中 4 次');
    expect(html).toContain('由 3 条归并');
    expect(html).toContain('避坑');
    expect(html).toContain('成功配方');
    expect(html.match(/升格为技能/g)?.length).toBe(2);
    expect(html.match(/升格为条件规则/g)?.length).toBe(1);
    expect(html.match(/升格为防复发钩子/g)?.length).toBe(1);
    expect(html.match(/不再提醒/g)?.length).toBeGreaterThanOrEqual(2);
  });

  it('没有候选时隐藏建议区且保留读取失败反馈', () => {
    expect(renderToString(<MemoryPromotionView candidates={null} />)).toBe('');
    expect(renderToString(<MemoryPromotionView candidates={[]} />)).toBe('');
    expect(renderToString(<MemoryPromotionView candidates={[]} error="读取失败" />)).toContain('role="alert"');
    expect(memoryPaneSource).toContain('<MemoryPromotionPanel');
  });

  it('未信任钩子升格后展示警示提示与「去钩子设置信任」按钮', () => {
    const html = renderToString(
      <MemoryPromotionView
        candidates={[]}
        untrustedHookNotice="已写入防复发钩子「check-sqlite」，但当前项目的钩子文件尚未信任，暂不会生效；请前往「钩子」设置页信任此文件。"
        onOpenHooksSettings={() => {}}
      />,
    );
    expect(html).toContain('text-[var(--status-warning)]');
    expect(html).toContain('已写入防复发钩子「check-sqlite」，但当前项目的钩子文件尚未信任');
    expect(html).toContain('去钩子设置信任');
  });

  it('确认弹窗为钩子草稿展示触发时机与匹配工具范围', () => {
    const htmlWithMatcher = renderToString(
      <MemoryPromotionConfirmBody
        draft={{
          kind: 'hook',
          name: 'guard-sqlite',
          description: 'desc',
          body: 'check',
          globs: [],
          hookEvent: 'PreToolUse',
          hookMatcher: 'run_command|edit_file',
        }}
      />,
    );
    const plainWithMatcher = htmlWithMatcher.replace(/<!-- -->/g, '');
    expect(plainWithMatcher).toContain('触发时机：调用工具前');
    expect(plainWithMatcher).toContain('匹配工具：执行命令、编辑文件');

    const htmlFallback = renderToString(
      <MemoryPromotionConfirmBody
        draft={{
          kind: 'hook',
          name: 'guard-sqlite',
          description: 'desc',
          body: 'check',
          globs: [],
          hookEvent: 'PreToolUse',
        }}
      />,
    );
    expect(htmlFallback.replace(/<!-- -->/g, '')).toContain('匹配工具：执行命令、写入文件、编辑文件、删除文件');
  });
});
