export type VaultUsagePolicy = 'ask' | 'autofill' | 'manual_only';
export interface VaultUsage {
  at: number;
  action: 'fill' | 'login' | 'revoke';
  outcome: 'success' | 'failed' | 'cancelled';
}
export interface VaultEntry {
  id: string;
  origin: string;
  alias: string;
  maskedAccount: string;
  policy: VaultUsagePolicy;
  exactOriginOnly: boolean;
  recentUsage: VaultUsage[];
  createdAt: number;
  updatedAt: number;
}
export type VaultPatch = Partial<Pick<VaultEntry, 'alias' | 'policy' | 'exactOriginOnly'>>;
export interface VaultStatus {
  available: boolean;
  count: number;
  promptAvailable: boolean;
}
export type VaultFailure = { status: 'busy' | 'cancelled' | 'timeout' | 'failed' };
export type VaultResult = VaultFailure | { status: 'saved'; entry: VaultEntry };

export type VaultRequestAction = 'fill' | 'login';
export type VaultAccountSummary = Pick<VaultEntry, 'id' | 'alias' | 'maskedAccount' | 'policy'>;
export type VaultRequestResolutionStatus = 'approved' | 'cancelled' | 'denied' | 'expired' | 'failed';
export type VaultRequestResolutionReason = 'user_cancelled' | 'timeout' | 'aborted' | 'window_changed'
  | 'window_closed' | 'page_navigated' | 'page_closed' | 'session_invalidated' | 'vault_unavailable'
  | 'prompt_failed' | 'prompt_busy' | 'denied';
export interface VaultCredentialRequest {
  id: string;
  sessionId: string;
  turnId: string;
  callId: string;
  windowId: string;
  pageId: string;
  documentId: string;
  targetId: string;
  origin: string;
  action: VaultRequestAction;
  accounts: VaultAccountSummary[];
  promptAvailable: boolean;
  createdAt: string;
  expiresAt: string;
}
interface VaultReceipt {
  maskedAccount?: string;
  alias?: string;
  temporary?: boolean;
  saved?: boolean;
}
export interface VaultCredentialResolution extends VaultReceipt {
  requestId: string;
  status: VaultRequestResolutionStatus;
  reason?: VaultRequestResolutionReason;
}
export type RespondVaultRequestInput = { sessionId: string; requestId: string } & (
  { mode: 'select'; entryId: string } | { mode: 'add' } | { mode: 'cancel' }
);
export interface RespondVaultRequestResult extends VaultReceipt {
  status: 'approved' | 'cancelled' | 'busy' | 'timeout' | 'failed';
  settled: boolean;
}

export type BrowserVaultFillResult = {
  ok: boolean; filledUsername: boolean; filledPassword: boolean; submitted: boolean;
  submitAttempts: 0 | 1; handedOver: boolean; outcome?: string; reason?: string;
};
export interface VaultQuickFillListResult {
  pageId: string; documentId: string; origin: string; ephemeral: boolean;
  accounts: VaultAccountSummary[]; promptAvailable: boolean;
}
export type VaultQuickFillInput = { pageId: string; documentId: string } & (
  { mode: 'select'; entryId: string; action: VaultRequestAction } |
  { mode: 'add'; action: VaultRequestAction } |
  { mode: 'replace'; entryId: string }
);
export type VaultQuickFillResult = {
  ok: boolean; status: string; pageId?: string; temporaryTab?: boolean; reason?: string;
};

export interface VaultHandbackResumeGuard {
  activeSessionId: string | null;
  sessionId: string;
  current: { id: string; kind: string; archivedAt?: string | null; deletedAt?: string | null; status: string } | null;
  running: boolean;
  worktreeCleaned: boolean;
}

/** 「交还并继续」只在当前主会话可接续时发事实续接消息；任何变化都保持暂停。 */
export function canContinueAfterVaultHandback(guard: VaultHandbackResumeGuard): boolean {
  const { current } = guard;
  return !!current && guard.activeSessionId === guard.sessionId && current.id === guard.sessionId &&
    current.kind === 'main' && !current.archivedAt && !current.deletedAt && !guard.running &&
    current.status !== 'running' && current.status !== 'waitingApproval' && !guard.worktreeCleaned;
}

export function isExactHttpsOrigin(raw: string): boolean {
  if (raw.length > 2048 || !URL.canParse(raw)) return false;
  const url = new URL(raw);
  return url.protocol === 'https:' && url.origin === raw;
}

export function isCanonicalDesktopAppOrigin(raw: string): boolean {
  return /^app:\/\/[a-z0-9](?:[a-z0-9._-]{0,126}[a-z0-9])?$/.test(raw)
    && !raw.includes('..') && !raw.endsWith('.exe');
}

export function parseVaultScopeOrigin(raw: string): string {
  if (isExactHttpsOrigin(raw) || isCanonicalDesktopAppOrigin(raw)) return raw;
  throw new Error('凭证来源无效');
}

export function buildDesktopAppOrigin(processName: string): string {
  const token = processName.trim().split(/[\\/]/).pop()!.trim().toLowerCase().replace(/\.exe$/, '');
  const origin = 'app://' + token;
  if (!isCanonicalDesktopAppOrigin(origin)) throw new Error('进程名无效');
  return origin;
}

export type DesktopVaultFillResult = {
  ok: boolean; status: string; filledUsername: boolean; filledPassword: boolean;
  submitted: false; handedOver: boolean; hwnd?: string; origin?: string; reason?: string;
};
