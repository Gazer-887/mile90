import { isDesktopSessionId, type DesktopSessionAction } from '../shared/desktop-session-action.js';

import { t } from '../shared/i18n/index.js';

const NEW_SESSION_ARG = '--jsll-action=new-session';
const OPEN_SESSION_PREFIX = '--jsll-open-session=';
const RECENT_COUNT = 3;

export interface TraySession {
  id: string;
  title: string;
  updatedAt: string;
  approval?: boolean;
  question?: boolean;
  unread?: boolean;
  active?: boolean;
}

export type TrayAction = DesktopSessionAction | { kind: 'show' | 'update' | 'quit' };

interface TrayMenuItem {
  label?: string;
  type?: 'separator';
  action?: TrayAction;
  submenu?: TrayMenuItem[];
}

export function parseDesktopSessionArgs(argv: readonly string[]): DesktopSessionAction | null {
  const args = argv.filter((arg) => arg === '--jsll-action' || arg.startsWith('--jsll-action=') ||
    arg === '--jsll-open-session' || arg.startsWith(OPEN_SESSION_PREFIX));
  if (args.length !== 1) return null;
  const [arg] = args;
  if (arg === NEW_SESSION_ARG) return { kind: 'new-session' };
  if (!arg?.startsWith(OPEN_SESSION_PREFIX)) return null;
  const sessionId = arg.slice(OPEN_SESSION_PREFIX.length);
  return isDesktopSessionId(sessionId) ? { kind: 'open-session', sessionId } : null;
}

export function desktopSessionArg(action: DesktopSessionAction): string {
  if (action.kind === 'new-session') return NEW_SESSION_ARG;
  if (!isDesktopSessionId(action.sessionId)) throw new Error(t('main.invalidSessionId'));
  return OPEN_SESSION_PREFIX + action.sessionId;
}

export function formatSessionMenuTitle(title: string, escapeMnemonic = true): string {
  const chars = Array.from(title.replace(/\p{Cc}/gu, ' ').replace(/\s+/g, ' ').trim() || t('main.untitledSession'));
  const short = chars.length > 36 ? chars.slice(0, 35).join('') + '…' : chars.join('');
  return escapeMnemonic ? short.replace(/&/g, '&&') : short;
}

export function sortRecentTraySessions(sessions: readonly TraySession[]): TraySession[] {
  return sessions.filter((item) => isDesktopSessionId(item.id))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
}

function attentionRank(session: TraySession): number {
  if (session.approval) return 1;
  if (session.question) return 2;
  if (session.unread) return 3;
  if (session.active) return 4;
  return 0;
}

function sessionItem(session: TraySession, prefix = ''): TrayMenuItem {
  return {
    label: prefix + formatSessionMenuTitle(session.title),
    action: { kind: 'open-session', sessionId: session.id },
  };
}

export function buildTrayMenu(sessions: readonly TraySession[]): TrayMenuItem[] {
  const recent = sortRecentTraySessions(sessions);
  const pending = recent.filter(attentionRank).sort((a, b) => attentionRank(a) - attentionRank(b));
  const menu: TrayMenuItem[] = [];
  if (pending.length) {
    const labels = ['', t('main.trayApproval'), t('main.trayQuestion'), t('main.trayUnread'), t('main.trayRunning')];
    menu.push({ label: t('main.trayPendingSessions'), submenu: pending.map((item) =>
      sessionItem(item, `[${labels[attentionRank(item)]}] `)) });
  }
  if (recent.length) {
    menu.push({ label: t('main.trayRecentSessions') }, ...recent.slice(0, RECENT_COUNT).map((item) => sessionItem(item)));
    if (recent.length > RECENT_COUNT) {
      menu.push({ label: t('main.trayMore'), submenu: recent.slice(RECENT_COUNT).map((item) => sessionItem(item)) });
    }
    menu.push({ type: 'separator' });
  }
  menu.push(
    { label: t('main.trayNewSession'), action: { kind: 'new-session' } },
    { label: t('main.trayShowMain'), action: { kind: 'show' } },
    { label: t('main.trayCheckUpdates'), action: { kind: 'update' } },
    { type: 'separator' },
    { label: t('main.trayQuit'), action: { kind: 'quit' } },
  );
  return menu;
}
