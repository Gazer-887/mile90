import { t } from '@shared/i18n';
import type {
  DeleteHookInput,
  HookEntry,
  HooksOverviewSnapshot,
  SaveHookInput,
  SetHookProjectTrustInput,
  TestHookInput,
  TestHookResult,
  UpdateHooksConfigInput,
} from '@shared/contracts';
import { formatErrorMessage, getBridgeOrNull } from './host-bridge';


export const HOOKS_CHANGED_EVENT = 'jsll:hooks-changed';

export function notifyHooksChanged(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent(HOOKS_CHANGED_EVENT));
  }
}

export function hasHookHost(): boolean {
  const bridge = getBridgeOrNull();
  return Boolean(bridge && typeof bridge.hookListOverview === 'function');
}

export async function hookListOverview(workspaceRoot?: string | null): Promise<{
  ok: boolean;
  data: HooksOverviewSnapshot | null;
  message: string | null;
}> {
  const bridge = getBridgeOrNull();
  if (!bridge?.hookListOverview) {
    return { ok: false, data: null, message: t('chat.hookHostUnavailable') };
  }
  try {
    const data = await bridge.hookListOverview(workspaceRoot);
    return { ok: true, data, message: null };
  } catch (err) {
    return { ok: false, data: null, message: formatErrorMessage(err).message };
  }
}

export async function hookSave(input: SaveHookInput): Promise<{
  ok: boolean;
  data: HookEntry | null;
  message: string | null;
}> {
  const bridge = getBridgeOrNull();
  if (!bridge?.hookSave) {
    return { ok: false, data: null, message: t('chat.hookHostUnavailable') };
  }
  try {
    const data = await bridge.hookSave(input);
    return { ok: true, data, message: null };
  } catch (err) {
    return { ok: false, data: null, message: formatErrorMessage(err).message };
  }
}

export async function hookDelete(input: DeleteHookInput): Promise<{
  ok: boolean;
  deleted: boolean;
  message: string | null;
}> {
  const bridge = getBridgeOrNull();
  if (!bridge?.hookDelete) {
    return { ok: false, deleted: false, message: t('chat.hookHostUnavailable') };
  }
  try {
    const res = await bridge.hookDelete(input);
    return { ok: true, deleted: Boolean(res?.deleted), message: null };
  } catch (err) {
    return { ok: false, deleted: false, message: formatErrorMessage(err).message };
  }
}

export async function hookUpdateConfig(patch: UpdateHooksConfigInput): Promise<{
  ok: boolean;
  data: HooksOverviewSnapshot | null;
  message: string | null;
}> {
  const bridge = getBridgeOrNull();
  if (!bridge?.hookUpdateConfig) {
    return { ok: false, data: null, message: t('chat.hookHostUnavailable') };
  }
  try {
    const data = await bridge.hookUpdateConfig(patch);
    return { ok: true, data, message: null };
  } catch (err) {
    return { ok: false, data: null, message: formatErrorMessage(err).message };
  }
}

export async function hookSetProjectTrust(input: SetHookProjectTrustInput): Promise<{
  ok: boolean;
  data: HooksOverviewSnapshot | null;
  message: string | null;
}> {
  const bridge = getBridgeOrNull();
  if (!bridge?.hookSetProjectTrust) {
    return { ok: false, data: null, message: t('chat.hookHostUnavailable') };
  }
  try {
    const data = await bridge.hookSetProjectTrust(input);
    return { ok: true, data, message: null };
  } catch (err) {
    return { ok: false, data: null, message: formatErrorMessage(err).message };
  }
}

export async function hookTest(input: TestHookInput): Promise<{
  ok: boolean;
  data: TestHookResult | null;
  message: string | null;
}> {
  const bridge = getBridgeOrNull();
  if (!bridge?.hookTest) {
    return { ok: false, data: null, message: t('chat.hookHostUnavailable') };
  }
  try {
    const data = await bridge.hookTest(input);
    return { ok: true, data, message: null };
  } catch (err) {
    return { ok: false, data: null, message: formatErrorMessage(err).message };
  }
}

export async function hookClearLogs(workspaceRoot?: string | null): Promise<{
  ok: boolean;
  data: HooksOverviewSnapshot | null;
  message: string | null;
}> {
  const bridge = getBridgeOrNull();
  if (!bridge?.hookClearLogs) {
    return { ok: false, data: null, message: t('chat.hookHostUnavailable') };
  }
  try {
    const data = await bridge.hookClearLogs(workspaceRoot);
    return { ok: true, data, message: null };
  } catch (err) {
    return { ok: false, data: null, message: formatErrorMessage(err).message };
  }
}
