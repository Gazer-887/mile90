import { describe, expect, it } from 'vitest';
import { moveSession, orderSessions, sessionCanvasDrop, sessionContainer } from '../../src/renderer/src/components/sidebar/session-order';

describe('会话拖拽落点与排序', () => {
  it('置顶与分组优先于项目，未归属与项目彼此独立', () => {
    const base = { pinnedAt: null, sectionId: null, projectId: 'a' };
    expect(sessionContainer({ ...base, pinnedAt: 'today', sectionId: 'one' })).toBe('pinned');
    expect(sessionContainer({ ...base, sectionId: 'one' })).toBe('section:one');
    expect(sessionContainer(base)).toBe('project:a');
    expect(sessionContainer({ ...base, projectId: null })).toBe('unassigned');
  });

  it('重排保留同容器成员，新到会话列在最上，其余仍按保存的顺序', () => {
    const order = moveSession(['a', 'b', 'c'], 'b', 'c', 'after');
    expect(order).toEqual(['a', 'c', 'b']);
    const sessions = ['new', 'c', 'b', 'a'].map(id => ({ id }));
    expect(orderSessions(sessions, order ?? undefined).map(session => session.id)).toEqual(['new', 'a', 'c', 'b']);
    expect(orderSessions(sessions).map(session => session.id)).toEqual(['new', 'c', 'b', 'a']);
    expect(moveSession(['a', 'b'], 'b', 'other-project', 'before')).toBeNull();
    expect(moveSession(['a', 'b'], 'a', 'b', 'before')).toBeNull();
  });

  it('在第三分界及最小栏宽周围保持互斥落区', () => {
    expect(sessionCanvasDrop(0.34, 726)).toBe('left');
    expect(sessionCanvasDrop(0.35, 726)).toBe('tab');
    expect(sessionCanvasDrop(0.65, 726)).toBe('tab');
    expect(sessionCanvasDrop(0.66, 726)).toBe('right');
    expect(sessionCanvasDrop(0.66, 725)).toBe('replace');
  });
});
