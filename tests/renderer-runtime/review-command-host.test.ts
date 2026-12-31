import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CommandsOverviewSnapshot, SlashCommandDetail } from '../../src/shared/contracts.js';
import { setActiveLocale, translate } from '../../src/shared/i18n/index.js';
import {
  commandListOverview,
  commandReadContent,
} from '../../src/renderer/src/services/command-host.js';

function reviewEntry() {
  return {
    id: 'builtin:review',
    command: 'review',
    title: '宿主内置标题',
    description: '宿主内置描述',
    argumentHint: null,
    source: 'builtin' as const,
    sourceLabel: 'Built-in',
    executionKind: 'action' as const,
    actionId: 'open_review' as const,
    skillSlug: null,
    filePath: null,
    enabled: true,
    readonly: true,
    overridesSource: null,
    shadowedBy: null,
  };
}

function overview(): CommandsOverviewSnapshot {
  return {
    commands: [reviewEntry()],
    config: { disabledCommandIds: [], autoDiscoverExternal: { projectClaudeCommands: false } },
    workspaceRoot: null,
    effectiveCommandCount: 1,
    customCommandCount: 0,
    skillCommandCount: 0,
  };
}

function detail(): SlashCommandDetail {
  return { entry: reviewEntry(), body: '宿主内置正文' };
}

afterEach(() => {
  setActiveLocale('zh-CN');
  vi.unstubAllGlobals();
});

describe('内置命令渲染层本地化', () => {
  it('英文下列表与详情正文都采用词典文案，中文下同样回退', async () => {
    const bridge = {
      commandListOverview: vi.fn(async () => overview()),
      commandReadContent: vi.fn(async () => detail()),
    };
    vi.stubGlobal('window', { jiushililu: bridge });

    setActiveLocale('en-US');
    const listed = await commandListOverview();
    expect(listed.ok).toBe(true);
    expect(listed.data?.commands[0]).toMatchObject({
      title: 'Code review',
      description: 'Open the independent code review panel, choose a change scope, and run a read-only review.',
    });
    const read = await commandReadContent({ commandId: 'builtin:review' });
    expect(read.ok).toBe(true);
    expect(read.data?.body).toBe(translate('en-US', 'errors.hostStage.reviewCommandBody'));
    expect(read.data?.body).not.toBe('宿主内置正文');

    setActiveLocale('zh-CN');
    const localized = await commandReadContent({ commandId: 'builtin:review' });
    expect(localized.data?.body).toContain('# /review');
    expect(localized.data?.body).not.toBe('宿主内置正文');
  });
});
