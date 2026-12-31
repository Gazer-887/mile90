import { afterEach, describe, expect, it } from 'vitest';
import { setActiveLocale } from '../../src/shared/i18n/index.js';
import { buildTrayMenu, formatSessionMenuTitle, parseDesktopSessionArgs } from '../../src/main/tray-menu.js';

describe('桌面会话快捷菜单', () => {
  afterEach(() => { setActiveLocale('zh-CN'); });
  it('空列表仅展示应用动作', () => {
    expect(buildTrayMenu([]).map((item) => item.label).filter(Boolean)).toEqual([
      '新建会话', '显示主窗口', '检查更新', '完全退出',
    ]);
  });

  it('热切英语后翻译动作、状态和空白标题，并保留会话 ID', () => {
    const sessions = [{ id: 's1', title: ' ', updatedAt: '2026-11-28T12:00:05Z', approval: true }];
    expect(buildTrayMenu(sessions)[0]?.submenu?.[0]?.label).toBe('[待审批] 未命名会话');

    setActiveLocale('en-US');
    const menu = buildTrayMenu(sessions);
    expect(menu[0]).toMatchObject({
      label: 'Pending / unread sessions',
      submenu: [{ label: '[Awaiting approval] Untitled session', action: { kind: 'open-session', sessionId: 's1' } }],
    });
    expect(menu.some((item) => item.label === 'Recent sessions')).toBe(true);
    expect(menu.find((item) => item.label === 'New session')?.action).toEqual({ kind: 'new-session' });
  });

  it('待审批和提问排在未读和运行中之前，最近三条平铺', () => {
    const sessions = [
      { id: 'run', title: '运行中', updatedAt: '2026-11-28T12:00:05Z', active: true },
      { id: 'read', title: '普通', updatedAt: '2026-11-28T12:00:04Z' },
      { id: 'unread', title: '未读', updatedAt: '2026-11-28T12:00:03Z', unread: true },
      { id: 'question', title: '提问', updatedAt: '2026-11-28T12:00:02Z', question: true },
      { id: 'approval', title: '审批', updatedAt: '2026-11-28T12:00:01Z', approval: true },
    ];
    const menu = buildTrayMenu(sessions);
    expect(menu[0]?.label).toBe('待处理 / 未读会话');
    expect(menu[0]?.submenu?.map((item) => item.action)).toEqual(
      ['approval', 'question', 'unread', 'run'].map((sessionId) => ({ kind: 'open-session', sessionId })),
    );
    const recent = menu.find((item) => item.label === '最近会话');
    const recentItems = menu.slice(menu.indexOf(recent!) + 1);
    expect(recentItems.slice(0, 3).map((item) => item.label)).toEqual(['运行中', '普通', '未读']);
    expect(recentItems[3]?.label).toBe('更多');
    expect(recentItems[3]?.submenu?.map((item) => item.label)).toEqual(['提问', '审批']);
  });

  it('标题截断保留 Unicode 字符并处理菜单助记符', () => {
    expect(formatSessionMenuTitle('   ')).toBe('未命名会话');
    expect(formatSessionMenuTitle('A & B\nC')).toBe('A && B C');
    expect(formatSessionMenuTitle('🐉'.repeat(50))).toBe(`${'🐉'.repeat(35)}…`);
  });

  it('接受安全快捷参数，拒绝注入、重复和冲突', () => {
    expect(parseDesktopSessionArgs(['app.exe', '--jsll-action=new-session'])).toEqual({ kind: 'new-session' });
    expect(parseDesktopSessionArgs(['app.exe', '--jsll-open-session=main_1-2'])).toEqual({ kind: 'open-session', sessionId: 'main_1-2' });
    for (const args of [
      [], ['--jsll-open-session=../x'], ['--jsll-open-session=x --other'], ['--jsll-open-session=x\n'],
      ['--jsll-open-session=x', '--jsll-action=new-session'], ['--jsll-open-session=x', '--jsll-open-session=x'],
      ['--jsll-action=unknown'], ['--jsll-open-session='], ['--jsll-open-session=' + 'a'.repeat(129)],
    ]) expect(parseDesktopSessionArgs(args)).toBeNull();
  });
});
