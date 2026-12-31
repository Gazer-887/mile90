import { AUTOMATIC_TEAM_TITLE, type CollaborationModelChoice, type CollaborationSelection } from '@shared/contracts';

export function createAutomaticTeamSelection(model?: CollaborationModelChoice): Extract<CollaborationSelection, { mode: 'auto' }> {
  return { kind: 'team', mode: 'auto', title: AUTOMATIC_TEAM_TITLE, ...(model ? { model } : {}) };
}
