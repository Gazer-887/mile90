import type { ImportTargetCategory } from '../../shared/memory/import-parser.js';
import { t } from '../../shared/i18n/index.js';
import { unsupported } from '../../core/errors.js';
import type {
  GovernanceActions,
  ClaimHandoffInput,
  ClaimHandoffResult,
  CreateHandoffInput,
  DreamRunResult,
  HandoffState,
  ListMemoryEntriesInput,
  ListUserProfilesInput,
  MemoryEntry,
  MemoryEvent,
  TurnMemoryActivityRecord,
  MemoryJournalEntry,
  MemoryPromotionCandidate,
  MemoryPromotionKind,
  MemoryPromotionResult,
  MemorySystemConfig,
  MemorySystemStatusSnapshot,
  PagedResult,
  ReflectRunStatus,
  RestoreMemoryInput,
  RestoreMemoryResult,
  RevokeMemoryInput,
  RevokeMemoryResult,
  RollbackUserProfileInput,
  SaveMemoryEntryInput,
  SaveUserProfileInput,
  SessionHandoff,
  ToggleUserProfileInput,
  UpdateMemoryConfigInput,
  UpdateMemoryEntryInput,
  UserProfileItem,
} from '../../shared/contracts.js';
import { IPC_CHANNELS } from '../ipc-channels.js';
import {
  governanceSchemas,
  memoryClaimHandoffInputSchema,
  memoryClassifyImportInputSchema,
  memoryCreateHandoffInputSchema,
  memoryDismissPromotionInputSchema,
  memoryDistillTurnInputSchema,
  memoryIdInputSchema,
  memoryListEntriesInputSchema,
  memoryListHandoffsInputSchema,
  memoryListJournalInputSchema,
  memoryListProfilesInputSchema,
  memoryOptionalProjectInputSchema,
  memoryPromoteInputSchema,
  memoryRestoreEntryInputSchema,
  memoryRevokeEntryInputSchema,
  memoryRollbackProfileInputSchema,
  memorySaveEntryInputSchema,
  memorySaveProfileInputSchema,
  memoryToggleProfileInputSchema,
  memoryUpdateConfigInputSchema,
  memoryGetTurnActivityInputSchema,
  memoryMarkTurnActivityReadInputSchema,
  memoryUpdateEntryInputSchema,
} from '../ipc-schemas.js';
import type { IpcHandlerRegistrar, IpcInputParser, IpcTargetWebContents } from './registration.js';

export interface DesktopMemoryStatusActions {
  getStatus(input?: { projectId?: string | null }): MemorySystemStatusSnapshot;
  subscribe(listener: (event: MemoryEvent) => void): () => void;
}

export function registerMemoryStatusHandlers(
  registerHandler: IpcHandlerRegistrar<IpcTargetWebContents>,
  parseWithSchema: IpcInputParser,
  requireMemory: () => DesktopMemoryStatusActions,
  resolvedMemory: DesktopMemoryStatusActions | undefined,
  getWindowWebContents: () => IpcTargetWebContents | IpcTargetWebContents[] | null,
): { cleanupWindow(webContentsId: number): void; dispose(): void } {
  const memorySubscribers = new Set<number>();
  const memoryEventBuffer: MemoryEvent[] = [];
  let memoryFlushTimer: ReturnType<typeof setTimeout> | null = null;
  const MEMORY_EVENT_FLUSH_MS = 40;
  const MEMORY_EVENT_BUFFER_MAX = 16;

  const flushMemoryEvents = (): void => {
    memoryFlushTimer = null;
    if (memoryEventBuffer.length === 0) return;
    const events = memoryEventBuffer.splice(0, memoryEventBuffer.length);
    if (memorySubscribers.size === 0) return;
    const windows = getWindowWebContents();
    const authorized = Array.isArray(windows) ? windows : windows ? [windows] : [];
    for (const wc of authorized) {
      if (!wc || !memorySubscribers.has(wc.id)) continue;
      if (wc.isDestroyed?.()) continue;
      try {
        wc.send(IPC_CHANNELS.MEMORY_EVENT, { events });
      } catch {
        // 关窗与投递交错时静默跳过
      }
    }
  };

  const queueMemoryEvent = (event: MemoryEvent): void => {
    if (memorySubscribers.size === 0) return;
    memoryEventBuffer.push(event);
    if (memoryEventBuffer.length >= MEMORY_EVENT_BUFFER_MAX) {
      if (memoryFlushTimer) {
        clearTimeout(memoryFlushTimer);
        memoryFlushTimer = null;
      }
      flushMemoryEvents();
      return;
    }
    if (!memoryFlushTimer) {
      memoryFlushTimer = setTimeout(flushMemoryEvents, MEMORY_EVENT_FLUSH_MS);
      (memoryFlushTimer as unknown as { unref?: () => void }).unref?.();
    }
  };

  const cleanupWindow = (webContentsId: number): void => {
    memorySubscribers.delete(webContentsId);
  };

  let unsubscribeMemoryEvents: (() => void) | null = null;
  if (resolvedMemory) {
    unsubscribeMemoryEvents = resolvedMemory.subscribe(queueMemoryEvent);
  }

  registerHandler(IPC_CHANNELS.MEMORY_SUBSCRIBE, (wc) => {
    requireMemory();
    memorySubscribers.add(wc.id);
    return { subscribed: true };
  });

  registerHandler(IPC_CHANNELS.MEMORY_UNSUBSCRIBE, (wc) => {
    cleanupWindow(wc.id);
    return { subscribed: false };
  });

  registerHandler(IPC_CHANNELS.MEMORY_GET_STATUS, (_wc, raw) => {
    const input = parseWithSchema(memoryOptionalProjectInputSchema, raw);
    return requireMemory().getStatus(input);
  });

  return {
    cleanupWindow,
    dispose() {
      unsubscribeMemoryEvents?.();
      unsubscribeMemoryEvents = null;
      memorySubscribers.clear();
      memoryEventBuffer.length = 0;
      if (memoryFlushTimer) {
        clearTimeout(memoryFlushTimer);
        memoryFlushTimer = null;
      }
    },
  };
}

export interface DesktopMemoryProfileActions {
  getConfig(): MemorySystemConfig;
  updateConfig(patch: UpdateMemoryConfigInput): MemorySystemConfig;
  listProfiles(input?: ListUserProfilesInput): PagedResult<UserProfileItem>;
  saveProfile(input: SaveUserProfileInput): UserProfileItem;
  toggleProfile(input: ToggleUserProfileInput): UserProfileItem;
  rollbackProfile(input: RollbackUserProfileInput): UserProfileItem;
  deleteProfile(id: string): { deleted: boolean };
}

export function registerMemoryProfileHandlers(
  registerHandler: IpcHandlerRegistrar,
  parseWithSchema: IpcInputParser,
  requireMemory: () => DesktopMemoryProfileActions,
): void {
  registerHandler(IPC_CHANNELS.MEMORY_GET_CONFIG, () => requireMemory().getConfig());

  registerHandler(IPC_CHANNELS.MEMORY_UPDATE_CONFIG, (_wc, raw) => {
    const input = parseWithSchema(memoryUpdateConfigInputSchema, raw);
    return requireMemory().updateConfig(input);
  });

  registerHandler(IPC_CHANNELS.MEMORY_LIST_PROFILES, (_wc, raw) => {
    const input = parseWithSchema(memoryListProfilesInputSchema, raw);
    return requireMemory().listProfiles(input);
  });

  registerHandler(IPC_CHANNELS.MEMORY_SAVE_PROFILE, (_wc, raw) => {
    const input = parseWithSchema(memorySaveProfileInputSchema, raw);
    return requireMemory().saveProfile(input);
  });

  registerHandler(IPC_CHANNELS.MEMORY_TOGGLE_PROFILE, (_wc, raw) => {
    const input = parseWithSchema(memoryToggleProfileInputSchema, raw);
    return requireMemory().toggleProfile(input);
  });

  registerHandler(IPC_CHANNELS.MEMORY_ROLLBACK_PROFILE, (_wc, raw) => {
    const input = parseWithSchema(memoryRollbackProfileInputSchema, raw);
    return requireMemory().rollbackProfile(input);
  });

  registerHandler(IPC_CHANNELS.MEMORY_DELETE_PROFILE, (_wc, raw) => {
    const input = parseWithSchema(memoryIdInputSchema, raw);
    return requireMemory().deleteProfile(input.id);
  });
}

export interface DesktopMemoryEntryActions extends Partial<GovernanceActions> {
  getTurnMemoryActivity?(input: { sessionId: string }): TurnMemoryActivityRecord[];
  markTurnMemoryActivityRead?(input: { sessionId: string; turnId: string; seenSavedIds?: string[] }): { updated: boolean };
  listEntries(input?: ListMemoryEntriesInput): PagedResult<MemoryEntry>;
  saveEntry(input: SaveMemoryEntryInput): MemoryEntry;
  updateEntry(input: UpdateMemoryEntryInput): MemoryEntry;
  revokeEntry(input: RevokeMemoryInput): RevokeMemoryResult;
  restoreEntry(input: RestoreMemoryInput): RestoreMemoryResult;
  listJournal(input?: { projectId?: string | null; limit?: number }): MemoryJournalEntry[];
}

export function registerMemoryEntryHandlers(
  registerHandler: IpcHandlerRegistrar,
  parseWithSchema: IpcInputParser,
  requireMemory: () => DesktopMemoryEntryActions,
): void {
  registerHandler(IPC_CHANNELS.MEMORY_PREVIEW_MAINTENANCE, (_wc, raw) => {
    const memory = requireMemory();
    if (!memory.previewMaintenance) throw unsupported(t('errors.host.memoryUnavailable'));
    return memory.previewMaintenance(parseWithSchema(governanceSchemas.previewMaintenance, raw));
  });
  registerHandler(IPC_CHANNELS.MEMORY_APPLY_MAINTENANCE_BATCH, (_wc, raw) => {
    const memory = requireMemory();
    if (!memory.applyMaintenanceBatch) throw unsupported(t('errors.host.memoryUnavailable'));
    return memory.applyMaintenanceBatch(parseWithSchema(governanceSchemas.applyMaintenanceBatch, raw));
  });
  registerHandler(IPC_CHANNELS.MEMORY_UNDO_MAINTENANCE_BATCH, (_wc, raw) => {
    const memory = requireMemory();
    if (!memory.undoMaintenanceBatch) throw unsupported(t('errors.host.memoryUnavailable'));
    return memory.undoMaintenanceBatch(parseWithSchema(governanceSchemas.undoMaintenanceBatch, raw));
  });
  registerHandler(IPC_CHANNELS.MEMORY_LIST_PROJECT_OVERRIDES, (_wc, raw) => {
    const memory = requireMemory();
    if (!memory.listProjectOverrides) throw unsupported(t('errors.host.memoryUnavailable'));
    return memory.listProjectOverrides(parseWithSchema(governanceSchemas.listProjectOverrides, raw));
  });
  registerHandler(IPC_CHANNELS.MEMORY_SET_PROJECT_OVERRIDE, (_wc, raw) => {
    const memory = requireMemory();
    if (!memory.setProjectOverride) throw unsupported(t('errors.host.memoryUnavailable'));
    return memory.setProjectOverride(parseWithSchema(governanceSchemas.setProjectOverride, raw));
  });
  registerHandler(IPC_CHANNELS.MEMORY_CLEAR_PROJECT_OVERRIDE, (_wc, raw) => {
    const memory = requireMemory();
    if (!memory.clearProjectOverride) throw unsupported(t('errors.host.memoryUnavailable'));
    return memory.clearProjectOverride(parseWithSchema(governanceSchemas.clearProjectOverride, raw));
  });
  registerHandler(IPC_CHANNELS.MEMORY_PREVIEW_REVOKE_MEMORY, (_wc, raw) => {
    const memory = requireMemory();
    if (!memory.previewRevokeMemory) throw unsupported(t('errors.host.memoryUnavailable'));
    return memory.previewRevokeMemory(parseWithSchema(governanceSchemas.previewRevokeMemory, raw));
  });
  registerHandler(IPC_CHANNELS.MEMORY_LIST_RESTORE_LINKED_ARTIFACTS, (_wc, raw) => {
    const memory = requireMemory();
    if (!memory.listRestoreLinkedArtifacts) throw unsupported(t('errors.host.memoryUnavailable'));
    return memory.listRestoreLinkedArtifacts(parseWithSchema(governanceSchemas.listRestoreLinkedArtifacts, raw));
  });
  registerHandler(IPC_CHANNELS.MEMORY_LIST_ENTRIES, (_wc, raw) => {
    const input = parseWithSchema(memoryListEntriesInputSchema, raw);
    return requireMemory().listEntries(input);
  });

  registerHandler(IPC_CHANNELS.MEMORY_SAVE_ENTRY, (_wc, raw) => {
    const input = parseWithSchema(memorySaveEntryInputSchema, raw);
    return requireMemory().saveEntry(input);
  });

  registerHandler(IPC_CHANNELS.MEMORY_GET_TURN_ACTIVITY, (_wc, raw) => {
    const input = parseWithSchema(memoryGetTurnActivityInputSchema, raw);
    const memory = requireMemory();
    if (!memory.getTurnMemoryActivity) throw unsupported(t('errors.host.memoryUnavailable'));
    return memory.getTurnMemoryActivity(input);
  });

  registerHandler(IPC_CHANNELS.MEMORY_MARK_TURN_ACTIVITY_READ, (_wc, raw) => {
    const input = parseWithSchema(memoryMarkTurnActivityReadInputSchema, raw);
    const memory = requireMemory();
    if (!memory.markTurnMemoryActivityRead) throw unsupported(t('errors.host.memoryUnavailable'));
    return memory.markTurnMemoryActivityRead(input);
  });

  registerHandler(IPC_CHANNELS.MEMORY_UPDATE_ENTRY, (_wc, raw) => {
    const input = parseWithSchema(memoryUpdateEntryInputSchema, raw);
    return requireMemory().updateEntry(input);
  });

  registerHandler(IPC_CHANNELS.MEMORY_REVOKE_ENTRY, (_wc, raw) => {
    const input = parseWithSchema(memoryRevokeEntryInputSchema, raw);
    return requireMemory().revokeEntry(input);
  });

  registerHandler(IPC_CHANNELS.MEMORY_RESTORE_ENTRY, (_wc, raw) => {
    const input = parseWithSchema(memoryRestoreEntryInputSchema, raw);
    return requireMemory().restoreEntry(input);
  });

  registerHandler(IPC_CHANNELS.MEMORY_LIST_JOURNAL, (_wc, raw) => {
    const input = parseWithSchema(memoryListJournalInputSchema, raw);
    return requireMemory().listJournal(input);
  });
}

export interface DesktopMemoryRunActions {
  distillTurn(input: {
    sessionId: string;
    turnId?: string | null;
  }): Promise<{ status: ReflectRunStatus; createdIds: string[]; reason: string }>;
  runDream(input?: { projectId?: string | null }): Promise<DreamRunResult>;
  cancelDream(): { canceled: boolean };
  classifyImportCandidates?(input: {
    items: ReadonlyArray<{ key: string; title: string; summary: string }>;
  }): Promise<{
    items: Array<{ key: string; category: ImportTargetCategory }>;
    usedModel: boolean;
    modelLabel: string | null;
  }>;
}

export function registerMemoryRunHandlers(
  registerHandler: IpcHandlerRegistrar,
  parseWithSchema: IpcInputParser,
  requireMemory: () => DesktopMemoryRunActions,
): void {
  registerHandler(IPC_CHANNELS.MEMORY_DISTILL_TURN, async (_wc, raw) => {
    const input = parseWithSchema(memoryDistillTurnInputSchema, raw);
    return await requireMemory().distillTurn(input);
  });

  registerHandler(IPC_CHANNELS.MEMORY_RUN_DREAM, async (_wc, raw) => {
    const input = parseWithSchema(memoryOptionalProjectInputSchema, raw);
    return await requireMemory().runDream(input);
  });

  registerHandler(IPC_CHANNELS.MEMORY_CANCEL_DREAM, () => requireMemory().cancelDream());

  registerHandler(IPC_CHANNELS.MEMORY_CLASSIFY_IMPORT, async (_wc, raw) => {
    const input = parseWithSchema(memoryClassifyImportInputSchema, raw);
    const fn = requireMemory().classifyImportCandidates;
    if (!fn) throw unsupported(t('errors.ipcHost.memoryPromotion'));
    return await fn(input);
  });
}

/** 经验升格的四项动作由宿主一并提供。 */
export interface DesktopMemoryPromotionActions {
  listPromotionCandidates?(input?: { projectId?: string | null }): MemoryPromotionCandidate[];
  promote?(input: { memoryId: string; kind: MemoryPromotionKind }): MemoryPromotionResult;
  dismissPromotion?(input: { memoryId: string }): { dismissed: true };
  takePromotionNotice?(input?: { projectId?: string | null }): { newCount: number; totalCount: number };
}

export function registerMemoryPromotionHandlers(
  registerHandler: IpcHandlerRegistrar,
  parseWithSchema: IpcInputParser,
  requireMemory: () => DesktopMemoryPromotionActions,
): void {
  const requirePromotion = () => {
    const memory = requireMemory();
    if (!memory.listPromotionCandidates || !memory.promote || !memory.dismissPromotion || !memory.takePromotionNotice) {
      throw unsupported(t('errors.ipcHost.memoryPromotion'));
    }
    return memory as Required<DesktopMemoryPromotionActions>;
  };
  registerHandler(IPC_CHANNELS.MEMORY_LIST_PROMOTIONS, (_wc, raw) => {
    const input = parseWithSchema(memoryOptionalProjectInputSchema, raw);
    return requirePromotion().listPromotionCandidates(input);
  });
  registerHandler(IPC_CHANNELS.MEMORY_PROMOTE, (_wc, raw) => {
    const input = parseWithSchema(memoryPromoteInputSchema, raw);
    return requirePromotion().promote(input);
  });
  registerHandler(IPC_CHANNELS.MEMORY_DISMISS_PROMOTION, (_wc, raw) => {
    const input = parseWithSchema(memoryDismissPromotionInputSchema, raw);
    return requirePromotion().dismissPromotion(input);
  });
  registerHandler(IPC_CHANNELS.MEMORY_TAKE_PROMOTION_NOTICE, (_wc, raw) => {
    const input = parseWithSchema(memoryOptionalProjectInputSchema, raw);
    return requirePromotion().takePromotionNotice(input);
  });
}

export interface DesktopMemoryHandoffActions {
  listHandoffs(input?: {
    projectId?: string | null;
    state?: HandoffState | 'all';
  }): SessionHandoff[];
  createHandoff(input: CreateHandoffInput): SessionHandoff;
  peekHandoff(id: string): SessionHandoff | null;
  claimHandoff(input: ClaimHandoffInput): ClaimHandoffResult;
  dismissHandoff(id: string): SessionHandoff;
}

export function registerMemoryHandoffHandlers(
  registerHandler: IpcHandlerRegistrar,
  parseWithSchema: IpcInputParser,
  requireMemory: () => DesktopMemoryHandoffActions,
): void {
  registerHandler(IPC_CHANNELS.MEMORY_LIST_HANDOFFS, (_wc, raw) => {
    const input = parseWithSchema(memoryListHandoffsInputSchema, raw);
    return requireMemory().listHandoffs(input);
  });

  registerHandler(IPC_CHANNELS.MEMORY_CREATE_HANDOFF, (_wc, raw) => {
    const input = parseWithSchema(memoryCreateHandoffInputSchema, raw);
    return requireMemory().createHandoff(input);
  });

  registerHandler(IPC_CHANNELS.MEMORY_PEEK_HANDOFF, (_wc, raw) => {
    const input = parseWithSchema(memoryIdInputSchema, raw);
    return requireMemory().peekHandoff(input.id);
  });

  registerHandler(IPC_CHANNELS.MEMORY_CLAIM_HANDOFF, (_wc, raw) => {
    const input = parseWithSchema(memoryClaimHandoffInputSchema, raw);
    return requireMemory().claimHandoff(input);
  });

  registerHandler(IPC_CHANNELS.MEMORY_DISMISS_HANDOFF, (_wc, raw) => {
    const input = parseWithSchema(memoryIdInputSchema, raw);
    return requireMemory().dismissHandoff(input.id);
  });
}
