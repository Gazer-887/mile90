export const SETTINGS_SECTIONS = [
  { id: 'general', group: 'basics' },
  { id: 'appearance', group: 'basics' },
  { id: 'shortcuts', group: 'basics' },
  { id: 'models', group: 'models' },
  { id: 'tools', group: 'models' },
  { id: 'agents-personal', group: 'agent' },
  { id: 'agents-behavior', group: 'agent' },
  { id: 'agents-browser', group: 'agent' },
  { id: 'agents-desktop', group: 'agent' },
  { id: 'agents-external-cli', group: 'agent' },
  { id: 'agents-memory', group: 'agent' },
  { id: 'agents-subagents', group: 'agent' },
  { id: 'agents-team', group: 'agent' },
  { id: 'agents-plugins', group: 'agent' },
  { id: 'agents-mcp', group: 'agent' },
  { id: 'agents-skills', group: 'agent' },
  { id: 'agents-commands', group: 'agent' },
  { id: 'agents-hooks', group: 'agent' },
  { id: 'data', group: 'data' },
  { id: 'data-stats', group: 'data' },
  { id: 'data-projects', group: 'data' },
  { id: 'ecosystem-doctor', group: 'data' },
  { id: 'data-vault', group: 'data' },
  { id: 'data-archive', group: 'data' },
] as const;

export type SettingsSectionId = (typeof SETTINGS_SECTIONS)[number]['id'];
export type SettingsGroupId = (typeof SETTINGS_SECTIONS)[number]['group'];
