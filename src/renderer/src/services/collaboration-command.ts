import type { BuiltinCommandActionId, CollaborationSelection, CollaborationStartInput } from '@shared/contracts';
import { getBridgeOrNull } from '@renderer/services/host-bridge';
import { createDirectSendRequestId } from '@renderer/services/initial-send-recovery';
import { t } from '@shared/i18n';
import { te } from '@shared/i18n/external-cli';
import { parseExternalCliCommand } from '@shared/external-cli-command';
import { DEFAULT_EXTERNAL_CLI_SETTINGS } from '@shared/desktop';
import { createAutomaticTeamSelection } from '@renderer/services/auto-team';

import { workbenchTabTitle } from '@shared/workbench-window';

export interface CollaborationCommandModel {
  providerId: string; modelId: string; routeGroupId?: string; reasoningEffort?: string | null;
}
export interface CollaborationCommandContext {
  sessionId: string; workspaceRoot: string; text: string; model: CollaborationCommandModel;
}
interface CollaborationCommandHooks {
  onBtwCreated?: (parentSessionId: string, sideSessionId: string) => void;
  /** 分栏与独立窗不展开主窗工作台，否则结果页签会挤掉发起命令的输入区。 */
  keepOriginVisible?: boolean;
  selection?: CollaborationSelection;
  requestId?: string;
  sendRequestId?: string;
}
function openOwnedTab(kind: 'team' | 'external-cli' | 'side-chat', sessionId: string, taskId?: string, keepOriginVisible = false): void {
  const add = getBridgeOrNull()?.workbenchLayoutAddTab;
  if (!add) return;
  void add({ kind, pane: 'primary', title: workbenchTabTitle(kind), sessionId: kind === 'side-chat' ? null : sessionId, reuse: 'kind',
    ...(keepOriginVisible ? { open: false } : {}),
    ...(kind === 'external-cli' ? { selectedExternalCliTaskId: taskId ?? null } : {}),
  }).then(() => keepOriginVisible ? undefined : getBridgeOrNull()?.workbenchLayoutFocusMain?.()).catch(() => undefined);
}
async function startBtw(context: CollaborationCommandContext, hooks: CollaborationCommandHooks): Promise<void> {
  const bridge = getBridgeOrNull();
  if (!context.text) throw new Error(t('chat.slashBtwNeedsQuestion'));
  if (!bridge?.createSideSession || !bridge.send) throw new Error(t('errors.hookBtwUnavailable'));
  const { providerId, modelId, routeGroupId, reasoningEffort } = context.model;
  const side = await bridge.createSideSession({ parentSessionId: context.sessionId, question: context.text, providerId, modelId, ...(routeGroupId ? { routeGroupId } : {}) });
  hooks.onBtwCreated?.(context.sessionId, side.id);
  await bridge.ensureSessionEvents?.(side.id);
  const send = bridge.send.bind(bridge);
  await send({ sessionId: side.id, text: context.text, clearDraft: true, providerId, modelId,
    ...(routeGroupId ? { routeGroupId } : {}), ...(reasoningEffort ? { reasoningEffort } : {}) });
}
export async function prepareCollaborationTeam(initial: CollaborationStartInput) {
  const call = getBridgeOrNull()?.collaborationStart;
  if (!call) throw new Error(t('errors.hookTeamSetupUnavailable'));
  let input = initial;
  try {
    const saved = localStorage.getItem(`jiushililu.collaboration-start:${initial.requestId}`);
    if (saved) input = JSON.parse(saved) as CollaborationStartInput;
    else localStorage.setItem(`jiushililu.collaboration-start:${initial.requestId}`, JSON.stringify(initial));
  } catch { /* 请求标识仍由草稿保存，存储不可用时不能改写标识。 */ }
  const result = await call(input);
  if (result.status !== 'ready') throw new Error(result.error ?? t('errors.hookTeamNotReady'));
  return result;
}
async function startTeam(context: CollaborationCommandContext, hooks: CollaborationCommandHooks): Promise<void> {
  const bridge = getBridgeOrNull();
  if (!context.text) throw new Error(t('chat.slashNeedsTask'));
  if (!bridge?.send) throw new Error(t('errors.hookTeamSetupUnavailable'));
  const requestId = hooks.requestId ?? crypto.randomUUID();
  const selection = hooks.selection?.kind === 'team' ? hooks.selection : createAutomaticTeamSelection();
  await prepareCollaborationTeam({ requestId, sessionId: context.sessionId, selection,
    coordinatorModel: { providerId: context.model.providerId, modelId: context.model.modelId } });
  // 沿用普通协作发送：核心根据本会话已就绪的队伍进行协调。
  const send = bridge.send.bind(bridge);
  await send({ sessionId: context.sessionId, text: context.text, clearDraft: false, requestId: hooks.sendRequestId ?? createDirectSendRequestId(),
    providerId: context.model.providerId, modelId: context.model.modelId,
    ...(context.model.routeGroupId ? { routeGroupId: context.model.routeGroupId } : {}),
    ...(context.model.reasoningEffort ? { reasoningEffort: context.model.reasoningEffort } : {}) });
  openOwnedTab('team', context.sessionId, undefined, hooks.keepOriginVisible);
}
async function dispatchExternal(context: CollaborationCommandContext, hooks: CollaborationCommandHooks): Promise<void> {
  if (!context.text) throw new Error(te('commandPromptRequired'));
  if (!context.sessionId) throw new Error(te('bridgeUnavailable'));
  const plan = parseExternalCliCommand(context.text);
  if (plan.kind === 'invalid') throw new Error(plan.error ?? te('commandPromptRequired'));
  const bridge = getBridgeOrNull();
  if (plan.kind === 'stop') {
    if (!bridge?.externalCliStop) throw new Error(te('bridgeUnavailable'));
    await bridge.externalCliStop(plan.taskId!);
    openOwnedTab('external-cli', context.sessionId, plan.taskId!, hooks.keepOriginVisible);
    return;
  }
  if (plan.kind !== 'dispatch') {
    openOwnedTab('external-cli', context.sessionId, 'taskId' in plan ? plan.taskId ?? undefined : undefined, hooks.keepOriginVisible);
    return;
  }
  const settings = await bridge?.getSettings?.();
  const config = settings?.externalCli ?? DEFAULT_EXTERNAL_CLI_SETTINGS;
  if (!config.enabled) throw new Error(te('cliDisabled'));
  const profileId = plan.profileId ?? config.profiles.find(profile => profile.enabled)?.id;
  if (!profileId) throw new Error(te('composerNoProfile'));
  if (!bridge?.externalCliDispatch) throw new Error(te('bridgeUnavailable'));
  if (plan.profileId && !config.profiles.some(profile => profile.enabled && profile.id === plan.profileId)) throw new Error(te('composerNoProfile'));
  const task = await bridge.externalCliDispatch({ profileId, prompt: plan.prompt!,
    mode: plan.mode ?? config.defaultMode, delivery: plan.delivery ?? 'worker',
    workspaceRoot: context.workspaceRoot, sessionId: context.sessionId });
  openOwnedTab('external-cli', context.sessionId, task.taskId, hooks.keepOriginVisible);
}
export async function executeCollaborationCommand(action: BuiltinCommandActionId,
  context: CollaborationCommandContext, hooks: CollaborationCommandHooks = {}): Promise<void> {
  if (action === 'open_btw') return startBtw(context, hooks);
  if (action === 'open_team') return startTeam(context, hooks);
  if (action === 'open_external_cli') return dispatchExternal(context, hooks);
  throw new Error(t('chat.slashCheckArguments', { command: action }));
}