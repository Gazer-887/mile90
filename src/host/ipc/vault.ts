import { approvalMismatch } from '../../core/errors.js';
import type { VaultRequestCoordinator } from '../vault-requests.js';
import { z } from 'zod';
import { unsupported } from '../../core/errors.js';
import { t } from '../../shared/i18n/index.js';
import type { SessionService } from '../../core/session-service.js';
import type { VaultEntry, VaultPatch, VaultResult, VaultStatus } from '../../shared/vault.js';
import { VAULT_CHANNELS as channels } from '../ipc-channels.js';
import { vaultPatchSchema, type VaultService } from '../vault-service.js';
import type { VaultPromptDriver, VaultPromptOptions } from '../vault-prompt.js';
import type { IpcHandlerRegistrar, IpcInputParser, IpcTargetWebContents } from './registration.js';

export { channels as VAULT_CHANNELS };
export interface DesktopVaultActions {
  listForPage?: VaultRequestCoordinator['listForPage'];
  quickFill?: VaultRequestCoordinator['quickFill'];
  listPendingRequests?: VaultRequestCoordinator['listPendingRequests'];
  respondRequest?: VaultRequestCoordinator['respondRequest'];
  getStatus(): VaultStatus;
  list(): VaultEntry[];
  addViaPrompt(): Promise<VaultResult>;
  replaceViaPrompt(id: string): Promise<VaultResult>;
  updateMeta(id: string, patch: VaultPatch): VaultEntry;
  delete(id: string): void;
  revokeGrants(id: string): VaultEntry;
}

export const vaultBindings = new WeakMap<SessionService, DesktopVaultActions>();
export function createVaultActions(vault: VaultService, driver: VaultPromptDriver,
  options: () => VaultPromptOptions, coordinator?: VaultRequestCoordinator): DesktopVaultActions {
  return {
    listForPage: coordinator?.listForPage.bind(coordinator),
    quickFill: coordinator?.quickFill.bind(coordinator),
    listPendingRequests: coordinator?.listPendingRequests.bind(coordinator),
    respondRequest: coordinator?.respondRequest.bind(coordinator),
    getStatus: () => vault.getStatus(driver),
    list: () => vault.listEntries(),
    addViaPrompt: () => vault.addViaPrompt(driver, options()),
    replaceViaPrompt: id => vault.replaceViaPrompt(driver, id, options()),
    updateMeta: (id, patch) => vault.updateEntryMeta(id, patch),
    delete: id => vault.deleteEntry(id),
    revokeGrants: id => vault.revokeEntryGrants(id),
  };
}

export function registerVaultHandlers(register: IpcHandlerRegistrar<IpcTargetWebContents>,
  parse: IpcInputParser, actions?: DesktopVaultActions,
  resolveWindowId: (sender: IpcTargetWebContents) => string | null = () => null) {
  const sessionId = z.string().min(1).max(256).refine(id => id.trim() === id);
  const requestId = z.string().regex(/^vreq_[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i);
  const response = z.discriminatedUnion('mode', [
    z.object({ sessionId, requestId, mode: z.literal('select'), entryId: z.string().uuid() }).strict(),
    z.object({ sessionId, requestId, mode: z.literal('add') }).strict(),
    z.object({ sessionId, requestId, mode: z.literal('cancel') }).strict(),
  ]);
  function windowId(sender: IpcTargetWebContents) {
    const id = resolveWindowId(sender);
    if (!id) throw approvalMismatch(t('errors.vaultUnavailable'));
    return id;
  }
  register(channels.VAULT_LIST_PENDING_REQUESTS, (sender, raw) => {
    const id = windowId(sender);
    const input = parse(z.object({ sessionId }).strict(), raw);
    return actions?.listPendingRequests?.(input.sessionId).filter(r => r.windowId === id) ?? [];
  });
  register(channels.VAULT_RESPOND_REQUEST, (sender, raw) => {
    const id = windowId(sender);
    const input = parse(response, raw);
    if (!actions?.respondRequest) throw unsupported(t('errors.vaultUnavailable'));
    return actions.respondRequest(input, id);
  });
  const page = z.object({ pageId: sessionId }).strict();
  const doc = page.extend({ documentId: sessionId });
  const action = z.enum(['fill', 'login']);
  const entryId = z.string().uuid();
  const quick = z.discriminatedUnion('mode', [
    doc.extend({ mode: z.literal('select'), entryId, action }).strict(),
    doc.extend({ mode: z.literal('add'), action }).strict(),
    doc.extend({ mode: z.literal('replace'), entryId }).strict(),
  ]);
  register(channels.VAULT_LIST_FOR_PAGE, (sender, raw) => {
    const id = windowId(sender);
    const input = parse(page, raw);
    if (!actions?.listForPage) throw unsupported(t('errors.vaultUnavailable'));
    return actions.listForPage(input.pageId, id);
  });
  register(channels.VAULT_QUICK_FILL, (sender, raw) => {
    const id = windowId(sender);
    const input = parse(quick, raw);
    if (!actions?.quickFill) throw unsupported(t('errors.vaultUnavailable'));
    return actions.quickFill(input, id);
  });
  const empty = z.object({}).strict().optional();
  const byId = z.object({ id: z.string().uuid() }).strict();
  const update = byId.extend({ patch: vaultPatchSchema.refine(p => Object.keys(p).length > 0) }).strict();
  function bind<T>(channel: string, schema: z.ZodType<T>, run: (a: DesktopVaultActions, input: T) => unknown) {
    register(channel, (_, raw) => {
      const input = parse(schema, raw);
      if (!actions) throw unsupported(t('errors.vaultUnavailable'));
      return run(actions, input);
    });
  }
  bind(channels.VAULT_GET_STATUS, empty, a => a.getStatus());
  bind(channels.VAULT_LIST, empty, a => a.list());
  bind(channels.VAULT_ADD_VIA_PROMPT, empty, a => a.addViaPrompt());
  bind(channels.VAULT_REPLACE_VIA_PROMPT, byId, (a, p) => a.replaceViaPrompt(p.id));
  bind(channels.VAULT_UPDATE_META, update, (a, p) => a.updateMeta(p.id, p.patch));
  bind(channels.VAULT_DELETE, byId, (a, p) => a.delete(p.id));
  bind(channels.VAULT_REVOKE_GRANTS, byId, (a, p) => a.revokeGrants(p.id));
}
