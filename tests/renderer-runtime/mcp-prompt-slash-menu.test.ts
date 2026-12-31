import { describe, expect, it } from 'vitest';
import type { SlashCommandEntry } from '../../src/shared/contracts';
import { buildSlashCommandMenu } from '../../src/renderer/src/components/chat/composer-slash';

/** M6-5 第 4 项：外部服务器提示词在斜杠菜单里单独成组，排在内置 / 自定义 / 技能之后。 */
const entry = (command: string, source: SlashCommandEntry['source']): SlashCommandEntry => ({
  id: command, command, title: command, description: '', argumentHint: null, source, sourceLabel: source,
  executionKind: source === 'builtin' ? 'action' : 'prompt', actionId: null, skillSlug: null, filePath: null,
  enabled: true, readonly: source === 'mcp', overridesSource: null, shadowedBy: null,
});

describe('斜杠菜单 · 外部服务器提示词', () => {
  it('单独成组，排在最后；按前缀筛选', () => {
    const entries = [entry('plan', 'builtin'), entry('mcp:fx:review', 'mcp'), entry('deploy', 'project')];
    expect(buildSlashCommandMenu(entries, '').groups.map((g) => g.label)).toEqual(['模式', '自定义', 'MCP']);
    const filtered = buildSlashCommandMenu(entries, 'mcp:fx');
    expect(filtered.groups.map((g) => g.label)).toEqual(['MCP']);
    expect(filtered.flatOptions.map((e) => e.command)).toEqual(['mcp:fx:review']);
  });
});
