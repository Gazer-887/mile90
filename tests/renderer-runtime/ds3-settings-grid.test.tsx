import React from 'react';
import { describe, expect, it } from 'vitest';
import {
  activeUnmounts,
  browserFixture,
  extractNodeText,
  FakeBrowserEnv,
  findElements,
  mountReactTree,
} from './plan18-stage2-ui-harness';
import { TeamSettingsPane } from '../../src/renderer/src/components/settings/sections/TeamSettingsPane';
import {
  DEFAULT_SKILLS_CONFIG,
  SkillsSettingsPane,
} from '../../src/renderer/src/components/settings/SkillsSettingsPane';
import type { SkillsOverviewSnapshot, TeamTemplate } from '@shared/contracts';

const template = (id: string, name: string): TeamTemplate => ({
  id,
  name,
  members: [{
    name: '执行员',
    role: 'executor',
    profileId: null,
    duty: '负责实现',
    modelId: null,
    providerId: null,
    enableWrite: true,
    enableMcp: false,
    enableSubagent: false,
    workspaceMode: 'inherit',
    brief: null,
  }],
  defaultReadonly: false,
  createdAt: '2026-12-10T00:00:00Z',
  archivedAt: null,
});

describe('DS-3 设置页固定列轨', () => {
  it('团队模板卡在宽区共享四列操作轨，每卡只有一枚细边副键', async () => {
    const env = new FakeBrowserEnv({});
    browserFixture.activeEnv = env;
    const mounted = mountReactTree(
      <TeamSettingsPane
        providers={[]}
        initialTemplates={[template('tpl-a', '短名称'), template('tpl-b', '名称更长的团队模板')]}
      />,
    );
    activeUnmounts.push(mounted.unmount);
    await mounted.settle(env);

    const groups = findElements(
      mounted.tree,
      (element) => element.type === 'div' && element.props['data-template-actions'] === '',
    );
    expect(groups).toHaveLength(2);
    for (const group of groups) {
      expect(group.props.className).toContain('@min-[44rem]/team-template:grid-cols-[6rem_8.5rem_6rem_5rem]');
      const buttons = findElements(group, (element) => element.type === 'button');
      expect(buttons).toHaveLength(4);
      expect(buttons.filter((button) => String(button.props.className).includes('control-secondary'))).toHaveLength(1);
      expect(buttons.some(button => String(button.props.className).includes('control-stamp'))).toBe(false);
      expect(buttons[3]?.props.className).toContain('text-[var(--status-danger)]');
    }
  });

  it('技能目录在宽区共享三列操作轨，不同模式文案不会改变列宽', async () => {
    const snapshot: SkillsOverviewSnapshot = {
      skills: [],
      rules: [],
      config: {
        ...DEFAULT_SKILLS_CONFIG,
        mounts: [
          { id: 'mount-a', dirPath: 'D:/skills/a', enabled: true, indexMode: 'on-demand', addedAt: '2026-12-10T00:00:00Z' },
          { id: 'mount-b', dirPath: 'D:/skills/a-much-longer-directory-name', enabled: false, indexMode: 'exposed', addedAt: '2026-12-10T00:00:00Z' },
        ],
      },
      workspaceRoot: 'F:/repo',
      effectiveSkillCount: 0,
      effectiveRuleCount: 0,
    };
    const env = new FakeBrowserEnv({ skillListOverview: async () => snapshot });
    browserFixture.activeEnv = env;
    const mounted = mountReactTree(<SkillsSettingsPane workspaceRoot="F:/repo" />);
    activeUnmounts.push(mounted.unmount);
    await mounted.settle(env);

    const rows = findElements(
      mounted.tree,
      (element) => element.type === 'div'
        && String(element.props.className ?? '').includes('/skill-mounts:grid-cols-[minmax(0,1fr)_17rem]'),
    );
    expect(rows).toHaveLength(2);

    const groups = findElements(
      mounted.tree,
      (element) => element.type === 'div' && element.props['data-skill-mount-actions'] === '',
    );
    expect(groups).toHaveLength(2);
    for (const group of groups) {
      expect(group.props.className).toContain('@min-[44rem]/skill-mounts:grid-cols-[11rem_2.5rem_2.5rem]');
      const remove = findElements(group, (element) => element.type === 'button'
        && element.props['data-pane-switch'] === undefined
        && String(element.props['aria-label'] ?? '').includes('D:/skills/')
        && String(element.props.className ?? '').includes('text-[var(--status-danger)]'));
      expect(remove).toHaveLength(1);
      expect(remove[0]?.props.className).toContain('text-[var(--status-danger)]');
    }

    const modeButtons = groups.map((group) => findElements(group, (element) => element.type === 'button'
      && !String(element.props['aria-label'] ?? '').includes('D:/skills/'))[0]);
    expect(modeButtons.map(extractNodeText)).toEqual([
      expect.stringContaining('始终可用'),
      expect.stringContaining('按需检索'),
    ]);
  });
});
