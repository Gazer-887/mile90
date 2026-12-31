import { describe, expect, it, vi } from 'vitest';
import type { SlashCommandEntry } from '@shared/contracts';
import { inlineSlashTokens } from '@renderer/components/chat/composer-slash';

function makeEntry(
  partial: Pick<SlashCommandEntry, 'id' | 'command' | 'title' | 'description' | 'source' | 'sourceLabel' | 'executionKind'> & {
    actionId?: SlashCommandEntry['actionId'];
  },
): SlashCommandEntry {
  return {
    ...partial,
    argumentHint: null,
    actionId: partial.actionId ?? null,
    skillSlug: null,
    filePath: null,
    enabled: true,
    readonly: true,
    shadowedBy: null,
    overridesSource: null,
  };
}

const mockOverviewEntries: SlashCommandEntry[] = [
  makeEntry({
    id: 'builtin:goal',
    command: 'goal',
    title: 'Goal',
    description: 'Set goal',
    source: 'builtin',
    sourceLabel: 'Built-in',
    executionKind: 'action',
    actionId: 'set_goal',
  }),
  makeEntry({
    id: 'builtin:plan',
    command: 'plan',
    title: 'Plan',
    description: 'Plan mode',
    source: 'builtin',
    sourceLabel: 'Built-in',
    executionKind: 'action',
    actionId: 'toggle_plan',
  }),
  makeEntry({
    id: 'builtin:team',
    command: 'team',
    title: 'Team',
    description: 'Open team',
    source: 'builtin',
    sourceLabel: 'Built-in',
    executionKind: 'action',
    actionId: 'open_team',
  }),
  makeEntry({
    id: 'custom:summary',
    command: '总结',
    title: '总结',
    description: '总结进度',
    source: 'project',
    sourceLabel: 'Project',
    executionKind: 'prompt',
  }),
];

vi.mock('@renderer/services/command-host', () => ({
  commandListOverview: vi.fn(async () => ({
    ok: true,
    data: { commands: mockOverviewEntries },
  })),
  commandResolve: vi.fn(async ({ text }: { text: string }) => ({
    ok: true,
    data: {
      matched: true,
      kind: 'prompt',
      expandedPrompt: `EXPANDED:${text}`,
    },
  })),
}));

import { readComposerSlashIntent } from '@renderer/services/composer-slash-intent';

describe('P30-1D 中文紧贴斜杠命令分词与意图解析', () => {
  it('正确拆出中文紧贴的 /goal、/plan、/team 及其后续任务正文', async () => {
    const goalIntent = await readComposerSlashIntent('/goal建立一个goal', null);
    expect(goalIntent).not.toBeNull();
    expect(goalIntent?.goal).toBe(true);
    expect(goalIntent?.commands).toEqual(['/goal']);
    expect(goalIntent?.text).toBe('建立一个goal');

    const planIntent = await readComposerSlashIntent('/plan帮我拆分登录与权限模块', null);
    expect(planIntent).not.toBeNull();
    expect(planIntent?.planForTurn).toBe(true);
    expect(planIntent?.commands).toEqual(['/plan']);
    expect(planIntent?.text).toBe('帮我拆分登录与权限模块');

    const teamIntent = await readComposerSlashIntent('/team做个原型', null);
    expect(teamIntent).not.toBeNull();
    expect(teamIntent?.action).toBe('open_team');
    expect(teamIntent?.commands).toEqual(['/team']);
    expect(teamIntent?.text).toBe('做个原型');

    const midSentence = await readComposerSlashIntent('先看看现状 /plan帮我做方案', null);
    expect(midSentence?.planForTurn).toBe(true);
    expect(midSentence?.text).toBe('先看看现状 帮我做方案');
  });

  it('支持自定义中文命令与已知命令表最长精确前缀匹配', async () => {
    const tokens = inlineSlashTokens('/总结今日改动', ['总结']);
    expect(tokens).toEqual([{ from: 0, to: 3, command: '总结' }]);

    const intent = await readComposerSlashIntent('/总结今日改动', null);
    expect(intent?.commands).toEqual(['/总结']);
    expect(intent?.text).toBe('EXPANDED:/总结 今日改动');
  });

  it('绝不误伤 URL、相对路径、Unix 路径、连续 ASCII 错词或代码行内示例', async () => {
    expect(inlineSlashTokens('https://a.com/goal')).toEqual([]);
    expect(inlineSlashTokens('src/goal/x.ts')).toEqual([]);
    expect(inlineSlashTokens('/usr/local/bin')).toEqual([]);

    expect(await readComposerSlashIntent('请检查 https://a.com/goal 和 src/goal/x.ts', null)).toBeNull();
    expect(await readComposerSlashIntent('/goal123', null)).toBeNull();
    expect(await readComposerSlashIntent('/goalfoo做测试', null)).toBeNull();
    expect(await readComposerSlashIntent('不要执行 `/goal建立一个goal` 示例', null)).toBeNull();
  });
});
