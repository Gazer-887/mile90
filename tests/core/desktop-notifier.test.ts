import { translate } from '../../src/shared/i18n/index.js';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SessionService } from '../../src/core/session-service.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { appSettingsPatchSchema } from '../../src/host/app-settings-schema.js';
import { DEFAULT_HOST_APP_SETTINGS } from '../../src/shared/desktop.js';
import {
  buildNoticeBody,
  classifyRunEvent,
  createDesktopNotifier,
  type DesktopNoticeSettings,
} from '../../src/main/desktop-notifier.js';
import type { RunEvent } from '../../src/shared/contracts.js';

/** 桌面通知单测：何时发、发什么、节流与点击路由；系统真弹窗由 Windows 桌面环境负责。 */
const event = (type: string, sessionId = 'sess_main'): RunEvent => ({ type, sessionId } as unknown as RunEvent);

function setup(overrides: { focused?: boolean; settings?: Partial<DesktopNoticeSettings> } = {}) {
  let now = 1_000_000;
  let focused = overrides.focused ?? false;
  const settings: DesktopNoticeSettings = { desktopNotifications: true, desktopNotificationSound: true, ...overrides.settings };
  const shown: { title: string; body: string; silent: boolean; onClick: () => void }[] = [];
  const opened: string[] = [];
  const sessions = {
    sess_main: { id: 'sess_main', title: '重构登录\n模块', kind: 'main' as const, parentSessionId: null },
    sess_member: { id: 'sess_member', title: '成员', kind: 'member' as const, parentSessionId: 'sess_main' },
  };
  const notifier = createDesktopNotifier({
    isWindowFocused: () => focused,
    getSettings: () => settings,
    getSession: (id) => (sessions as Record<string, (typeof sessions)['sess_main'] | (typeof sessions)['sess_member']>)[id] ?? null,
    show: (input) => shown.push(input),
    openSession: (id) => opened.push(id),
    nowMs: () => now,
  });
  return { notifier, shown, opened, settings, tick: (ms: number) => { now += ms; }, focus: (v: boolean) => { focused = v; } };
}

describe('桌面通知', () => {
  it('窗口不在前台时，四类事件各发一次；正文只有会话标题与状态', () => {
    const { notifier, shown } = setup();
    for (const type of ['turn.completed', 'turn.failed', 'approval.requested', 'question.requested']) notifier.handle(event(type));
    expect(shown.map((n) => n.body)).toEqual([
      '会话「重构登录 模块」已完成', '会话「重构登录 模块」出错中止', '会话「重构登录 模块」等你批准', '会话「重构登录 模块」在等你回答',
    ]);
    expect(shown.every((n) => n.title === '九十里路' && n.silent === false)).toBe(true);
  });

  it('窗口在前台、关掉开关、无关事件：都不发；关掉提示音则静音', () => {
    const focused = setup({ focused: true });
    focused.notifier.handle(event('turn.completed'));
    expect(focused.shown).toEqual([]);
    // 前提校准：同一实例切到后台后就会发
    focused.focus(false);
    focused.notifier.handle(event('turn.completed'));
    expect(focused.shown).toHaveLength(1);

    const off = setup({ settings: { desktopNotifications: false } });
    off.notifier.handle(event('approval.requested'));
    expect(off.shown).toEqual([]);

    const quiet = setup({ settings: { desktopNotificationSound: false } });
    quiet.notifier.handle(event('message.delta'));
    quiet.notifier.handle(event('usage.recorded'));
    expect(quiet.shown).toEqual([]);
    quiet.notifier.handle(event('turn.completed'));
    expect(quiet.shown[0]!.silent).toBe(true);
  });

  it('同一会话同一类别 10 秒内只发一次；不同类别不互相吞', () => {
    const { notifier, shown, tick } = setup();
    notifier.handle(event('approval.requested'));
    notifier.handle(event('approval.requested'));
    notifier.handle(event('turn.completed'));
    expect(shown).toHaveLength(2);
    tick(10_000);
    notifier.handle(event('approval.requested'));
    expect(shown).toHaveLength(3);
  });

  it('团队成员只提醒审批与提问，点开落到挂靠的主会话；未知会话不发', () => {
    const { notifier, shown, opened } = setup();
    notifier.handle(event('turn.completed', 'sess_member'));
    expect(shown).toEqual([]);
    notifier.handle(event('approval.requested', 'sess_member'));
    expect(shown).toHaveLength(1);
    expect(shown[0]!.body).toContain('重构登录');
    shown[0]!.onClick();
    expect(opened).toEqual(['sess_main']);
    notifier.handle(event('turn.completed', 'missing'));
    expect(shown).toHaveLength(1);
  });

  it('分类与文案：控制字符清掉、超长截断；区分取消与审批拒绝', () => {
    expect(classifyRunEvent({ type: 'turn.stopped' } as RunEvent)).toBeNull();
    expect(classifyRunEvent({ type: 'turn.failed', payload: { error: { code: 'ABORTED' } } } as unknown as RunEvent)).toBeNull();
    expect(classifyRunEvent({ type: 'turn.failed', payload: { error: { code: 'APPROVAL_DENIED' } } } as unknown as RunEvent)).toBe('denied');
    expect(classifyRunEvent({ type: 'turn.failed', payload: { error: { code: 'INTERNAL_ERROR' } } } as unknown as RunEvent)).toBe('failed');
    expect(buildNoticeBody('a'.repeat(60), 'completed')).toBe(`会话「${'a'.repeat(39)}…」已完成`);
    expect(buildNoticeBody('', 'failed')).toBe('会话「未命名会话」出错中止');
    expect(buildNoticeBody('任务', 'denied')).toBe('会话「任务」已拒绝，未执行');
    expect(buildNoticeBody('x\u202ey', 'question')).toBe('会话「x y」在等你回答');

    const { notifier, shown } = setup();
    notifier.handle({ type: 'turn.failed', sessionId: 'sess_main', payload: { error: { code: 'ABORTED' } } } as unknown as RunEvent);
    expect(shown).toEqual([]);
    notifier.handle({ type: 'turn.failed', sessionId: 'sess_main', payload: { error: { code: 'APPROVAL_DENIED' } } } as unknown as RunEvent);
    expect(shown.map((n) => n.body)).toEqual(['会话「重构登录 模块」已拒绝，未执行']);
  });

  it('全局订阅收到所有会话的轮次事件；监听者抛错不影响按会话订阅与本轮完成', async () => {
    const root = mkdtempSync(join(tmpdir(), 'jiushililu-notify-'));
    const workspace = join(root, 'workspace');
    mkdirSync(workspace);
    const storage = new SqliteStorage({ dataDir: join(root, 'data') });
    try {
      const service = new SessionService({
        storage,
        providerPort: { name: 'test', async *streamTurn() { yield { type: 'text-delta', delta: '好的' }; } },
      });
      const seen: string[] = [];
      service.subscribeAll((evt) => { if (evt.type === 'turn.completed') seen.push(evt.sessionId); });
      const off = service.subscribeAll(() => { throw new Error('通知失败'); });
      const a = service.createSession({ workspaceRoot: workspace, title: 'A', permissionMode: 'ask' });
      const b = service.createSession({ workspaceRoot: workspace, title: 'B', permissionMode: 'ask' });
      const perSession: string[] = [];
      service.subscribe(a.id, (evt) => perSession.push(evt.type));
      const sentA = await service.send({ sessionId: a.id, text: '你好' });
      await service.send({ sessionId: b.id, text: '你好' });
      expect(sentA.turn.status).toBe('completed');
      expect(seen).toEqual([a.id, b.id]);
      expect(perSession).toContain('turn.completed');
      off();
    } finally {
      storage.close();
      rmSync(root, { recursive: true, force: true, maxRetries: 4 });
    }
  });

  it('设置：两项开关默认开、可保存；设置页有对应开关', () => {
    expect(DEFAULT_HOST_APP_SETTINGS).toMatchObject({ desktopNotifications: true, desktopNotificationSound: true });
    expect(appSettingsPatchSchema.parse({ desktopNotifications: false, desktopNotificationSound: false }))
      .toEqual({ desktopNotifications: false, desktopNotificationSound: false });
    const pane = readFileSync(join(process.cwd(), 'src/renderer/src/components/settings/sections/GeneralSettingsPane.tsx'), 'utf8');
    expect(pane).toContain("label={t('settings.a.general.desktopNotifications')}");
    expect(translate('zh-CN', 'settings.a.general.desktopNotifications')).toBe('桌面通知');
    expect(pane).toContain("label={t('settings.a.general.notificationSound')}");
    expect(translate('zh-CN', 'settings.a.general.notificationSound')).toBe('通知提示音');
  });
});
