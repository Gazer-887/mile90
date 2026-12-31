import { t } from '@shared/i18n/index.js';
import type {
  DeleteSkillInput,
  SaveSkillInput,
  SkillDetail,
  SkillEntry,
  SkillsOverviewSnapshot,
  UpdateSkillsConfigInput,
} from '@shared/contracts';
import type { PickDirectoryResult } from '../types/bridge';
import { formatErrorMessage, getBridgeOrNull } from './host-bridge';

export function hasSkillHost(): boolean {
  const bridge = getBridgeOrNull();
  return Boolean(bridge && typeof bridge.skillListOverview === 'function');
}

export async function skillListOverview(workspaceRoot?: string | null): Promise<{
  ok: boolean;
  data: SkillsOverviewSnapshot | null;
  message: string | null;
}> {
  const bridge = getBridgeOrNull();
  if (!bridge?.skillListOverview) {
    return { ok: false, data: null, message: t('workbench.rendererSkillUnavailable') };
  }
  try {
    const data = await bridge.skillListOverview(workspaceRoot);
    return { ok: true, data, message: null };
  } catch (err) {
    return { ok: false, data: null, message: formatErrorMessage(err).message };
  }
}

export async function skillReadContent(input: {
  skillId: string;
  workspaceRoot?: string | null;
}): Promise<{
  ok: boolean;
  data: SkillDetail | null;
  message: string | null;
}> {
  const bridge = getBridgeOrNull();
  if (!bridge?.skillReadContent) {
    return { ok: false, data: null, message: t('workbench.rendererSkillUnavailable') };
  }
  try {
    const data = await bridge.skillReadContent(input);
    return { ok: true, data: data ?? null, message: null };
  } catch (err) {
    return { ok: false, data: null, message: formatErrorMessage(err).message };
  }
}

export async function skillSave(input: SaveSkillInput): Promise<{
  ok: boolean;
  data: SkillEntry | null;
  message: string | null;
}> {
  const bridge = getBridgeOrNull();
  if (!bridge?.skillSave) {
    return { ok: false, data: null, message: t('workbench.rendererSkillUnavailable') };
  }
  try {
    const data = await bridge.skillSave(input);
    return { ok: true, data, message: null };
  } catch (err) {
    return { ok: false, data: null, message: formatErrorMessage(err).message };
  }
}

export async function skillDelete(input: DeleteSkillInput): Promise<{
  ok: boolean;
  deleted: boolean;
  message: string | null;
}> {
  const bridge = getBridgeOrNull();
  if (!bridge?.skillDelete) {
    return { ok: false, deleted: false, message: t('workbench.rendererSkillUnavailable') };
  }
  try {
    const res = await bridge.skillDelete(input);
    return { ok: true, deleted: Boolean(res?.deleted), message: null };
  } catch (err) {
    return { ok: false, deleted: false, message: formatErrorMessage(err).message };
  }
}

export async function skillUpdateConfig(
  patch: UpdateSkillsConfigInput & { workspaceRoot?: string | null },
): Promise<{
  ok: boolean;
  data: SkillsOverviewSnapshot | null;
  message: string | null;
}> {
  const bridge = getBridgeOrNull();
  if (!bridge?.skillUpdateConfig) {
    return { ok: false, data: null, message: t('workbench.rendererSkillUnavailable') };
  }
  try {
    const data = await bridge.skillUpdateConfig(patch);
    return { ok: true, data, message: null };
  } catch (err) {
    return { ok: false, data: null, message: formatErrorMessage(err).message };
  }
}

export async function pickSkillDirectory(): Promise<PickDirectoryResult> {
  const bridge = getBridgeOrNull();
  if (!bridge?.pickDirectory) {
    return {
      canceled: true,
      path: null,
      error: t('workbench.rendererSkillPickerUnavailable'),
    };
  }
  try {
    return await bridge.pickDirectory({ title: t('workbench.rendererSkillChooseDirectory') });
  } catch (err) {
    return {
      canceled: true,
      path: null,
      error: formatErrorMessage(err).message,
    };
  }
}
