import { t } from '../../shared/i18n/index.js';
import { unsupported } from '../../core/errors.js';
import type {
  DeleteSkillInput,
  SaveSkillInput,
  SkillDetail,
  SkillEntry,
  SkillsOverviewSnapshot,
  UpdateSkillsConfigInput,
} from '../../shared/contracts.js';
import { IPC_CHANNELS } from '../ipc-channels.js';
import {
  skillDeleteSchema,
  skillOptionalWorkspaceSchema,
  skillReadContentSchema,
  skillSaveSchema,
  skillUpdateConfigSchema,
} from '../ipc-schemas.js';
import type { IpcHandlerRegistrar, IpcInputParser } from './registration.js';
import {
  assertAuthorizedWorkspaceRoot,
  assertSafeMountDirectory,
  type WorkspaceAuthorizationContext,
} from './workspace-guard.js';

export interface DesktopSkillActions {
  listOverview(workspaceRoot?: string | null): SkillsOverviewSnapshot;
  readContent(input: { skillId: string; workspaceRoot?: string | null }): SkillDetail | null;
  save(input: SaveSkillInput): SkillEntry;
  delete(input: DeleteSkillInput): { deleted: boolean };
  updateConfig(
    patch: UpdateSkillsConfigInput & { workspaceRoot?: string | null },
  ): SkillsOverviewSnapshot;
}

export function registerSkillHandlers(
  registerHandler: IpcHandlerRegistrar,
  parseWithSchema: IpcInputParser,
  resolvedSkill: DesktopSkillActions | undefined,
  workspaceCtx: WorkspaceAuthorizationContext,
): void {
  const requireSkill = (): DesktopSkillActions => {
    if (!resolvedSkill) {
      throw unsupported(t('errors.ipcHost.skillService'));
    }
    return resolvedSkill;
  };

  registerHandler(IPC_CHANNELS.SKILL_LIST_OVERVIEW, async (_wc, raw) => {
    const input = parseWithSchema(skillOptionalWorkspaceSchema, raw);
    await assertAuthorizedWorkspaceRoot(input?.workspaceRoot, workspaceCtx);
    return requireSkill().listOverview(input?.workspaceRoot ?? null);
  });

  registerHandler(IPC_CHANNELS.SKILL_READ_CONTENT, async (_wc, raw) => {
    const input = parseWithSchema(skillReadContentSchema, raw);
    await assertAuthorizedWorkspaceRoot(input.workspaceRoot, workspaceCtx);
    return requireSkill().readContent(input);
  });

  registerHandler(IPC_CHANNELS.SKILL_SAVE, async (_wc, raw) => {
    const input = parseWithSchema(skillSaveSchema, raw);
    await assertAuthorizedWorkspaceRoot(input.workspaceRoot, workspaceCtx);
    return requireSkill().save(input);
  });

  registerHandler(IPC_CHANNELS.SKILL_DELETE, async (_wc, raw) => {
    const input = parseWithSchema(skillDeleteSchema, raw);
    await assertAuthorizedWorkspaceRoot(input.workspaceRoot, workspaceCtx);
    return requireSkill().delete(input);
  });

  registerHandler(IPC_CHANNELS.SKILL_UPDATE_CONFIG, async (_wc, raw) => {
    const input = parseWithSchema(skillUpdateConfigSchema, raw);
    await assertAuthorizedWorkspaceRoot(input.workspaceRoot, workspaceCtx);
    for (const mount of input.mounts ?? []) {
      assertSafeMountDirectory(mount.dirPath, workspaceCtx.getPathPolicy);
    }
    return requireSkill().updateConfig(input);
  });
}
