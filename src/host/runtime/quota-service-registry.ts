/**
 * Process-wide `QuotaService` registry keyed by the storage instance.
 *
 * Why a registry instead of another constructor call: provider responses are
 * sniffed into the service's in-memory window list. A second service backed by
 * the same database would only see the persisted cache at load time, so the IPC
 * snapshot could silently lag behind headers observed moments earlier.
 */
import type { AppSettings } from '../../shared/desktop.js';
import { QuotaService, type QuotaServiceOptions } from './quota-service.js';
import type { ProviderQuotaAdapter } from '../../core/provider/quota-tracker.js';

const registry = new WeakMap<object, QuotaService>();

export interface QuotaServiceRegistryOptions {
  storage: QuotaServiceOptions['storage'];
  getSettings?: () => Pick<AppSettings, 'localQuotaRules'> | null;
  now?: () => number;
  adapters?: readonly ProviderQuotaAdapter[];
}

export function getOrCreateQuotaService(options: QuotaServiceRegistryOptions): QuotaService {
  const key = options.storage as object;
  const service = registry.get(key) ?? new QuotaService({
    storage: options.storage,
    getSettings: options.getSettings,
    now: options.now,
  });
  registry.set(key, service);
  for (const adapter of options.adapters ?? []) service.registerAdapter(adapter);
  return service;
}

/** Test seam: drop the shared instance so a fresh storage object starts clean. */
export function resetQuotaServiceForTests(storage: object): void {
  registry.delete(storage);
}
