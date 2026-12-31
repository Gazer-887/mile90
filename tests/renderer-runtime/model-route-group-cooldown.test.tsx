import {
  activeUnmounts, browserFixture, extractNodeText, FakeBrowserEnv, findElements, mountReactTree,
} from './plan18-stage2-ui-harness';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModelRouteGroup, ModelRouteMemberStatus, ProviderConfigPublic } from '@shared/contracts';
import type { DesktopBridge, TestProviderConnectionResult } from '@shared/desktop';
import { ModelRouteGroupsCard } from '../../src/renderer/src/components/settings/ModelRouteGroupsCard';
import { ModelRouteGroupDetailPane } from '../../src/renderer/src/components/settings/ModelRouteGroupDetailPane';

const primary = { providerId: 'provider', modelId: '主模型' };
const fallback = { providerId: 'provider', modelId: '备用模型' };
const group: ModelRouteGroup = {
  id: 'route', name: '测试路由组', members: [primary, fallback], strategy: 'priority-fallback', cooldownSec: 30,
};
const provider: ProviderConfigPublic = {
  id: primary.providerId, name: '测试供应商', protocol: 'openai-compatible', baseUrl: 'https://example.invalid/v1',
  defaultModelId: primary.modelId, models: [primary.modelId, fallback.modelId], hasApiKey: true, updatedAt: '',
};
const refreshLabel = '刷新冷却状态';
const resetLabel = '重置冷却';
const readInput = { groupId: group.id, reset: false };
const resetInput = { groupId: group.id, reset: true };

type GetStatus = DesktopBridge['getModelRouteStatus'];

function snapshot(first: number | null, second: number | null = null): ModelRouteMemberStatus[] {
  return [{ ...primary, cooldownUntil: first }, { ...fallback, cooldownUntil: second }];
}

function mountCard(getModelRouteStatus: GetStatus) {
  const env = new FakeBrowserEnv({ getModelRouteStatus });
  browserFixture.activeEnv = env;
  Object.assign(window, { setInterval, clearInterval });
  Object.assign(document, { hidden: false });
  const card = mountReactTree(
    <ModelRouteGroupsCard groups={[group]} providers={[provider]} modelMetadata={[]} onSave={async () => true} />,
  );
  activeUnmounts.push(card.unmount);
  const button = (label: string) => {
    const [match] = findElements(card.tree, (el) => el.type === 'button' && extractNodeText(el) === label);
    expect(match, `找不到「${label}」按钮`).toBeDefined();
    return match!;
  };
  return {
    button,
    text: () => extractNodeText(card.tree),
    rows: () => findElements(card.tree, (el) => el.type === 'li').map(extractNodeText),
    click(label: string) {
      const { disabled, onClick } = button(label).props;
      expect(disabled).toBe(false);
      (onClick as () => void)();
    },
    setHidden(hidden: boolean) {
      Object.assign(document, { hidden });
      for (const notify of env.docListeners.get('visibilitychange') ?? []) {
        notify(new Event('visibilitychange'));
      }
    },
    unmount: card.unmount,
  };
}

describe('模型路由组冷却状态', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(new Date('2026-12-02T00:00:00Z'));
  });

  afterEach(() => vi.useRealTimers());

  it('空列表保持空闲，手动刷新后只按秒更新展示，最后一项归零即停表', async () => {
    const read = vi.fn<GetStatus>().mockResolvedValueOnce([]).mockImplementationOnce(async () => {
      const now = Date.now();
      return snapshot(now + 2_000, now + 1_000);
    });
    const card = mountCard(read);

    expect(card.text()).toContain('正在读取冷却状态');
    await vi.advanceTimersByTimeAsync(0);
    expect(read.mock.calls).toEqual([[readInput]]);
    expect(card.rows()).toEqual(['1. 主模型 · 测试供应商', '2. 备用模型 · 测试供应商']);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(read).toHaveBeenCalledTimes(1);

    card.click(refreshLabel);
    await vi.advanceTimersByTimeAsync(0);
    expect(read.mock.calls).toEqual([[readInput], [readInput]]);
    expect(card.rows()).toEqual([expect.stringContaining('冷却中 · 2 秒'), expect.stringContaining('冷却中 · 1 秒')]);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(999);
    expect(card.rows()[0]).toContain('冷却中 · 2 秒');
    await vi.advanceTimersByTimeAsync(1);
    expect(card.rows()).toEqual([expect.stringContaining('冷却中 · 1 秒'), expect.stringContaining('未冷却')]);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(card.rows()).toEqual([expect.stringContaining('未冷却'), expect.stringContaining('未冷却')]);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(read.mock.calls).toEqual([[readInput], [readInput]]);
  });

  it('隐藏时停表，重新可见或聚焦时按到期时间校正且不再读取宿主', async () => {
    const until = Date.now() + 4_000;
    const read = vi.fn<GetStatus>().mockResolvedValue(snapshot(until));
    const card = mountCard(read);
    await vi.advanceTimersByTimeAsync(0);
    expect(card.rows()[0]).toContain('冷却中 · 4 秒');
    expect(vi.getTimerCount()).toBe(1);

    card.setHidden(true);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(3_000);
    card.setHidden(false);
    expect(card.rows()[0]).toContain('冷却中 · 1 秒');
    expect(vi.getTimerCount()).toBe(1);

    vi.setSystemTime(until);
    window.dispatchEvent(new Event('focus'));
    expect(card.rows()[0]).toContain('未冷却');
    expect(vi.getTimerCount()).toBe(0);
    expect(read.mock.calls).toEqual([[readInput]]);
  });

  it('重置只请求一次，迟到的旧刷新结果不能让冷却复活', async () => {
    const stale = Promise.withResolvers<ModelRouteMemberStatus[]>();
    const reset = Promise.withResolvers<ModelRouteMemberStatus[]>();
    const until = Date.now() + 5_000;
    const read = vi.fn<GetStatus>()
      .mockResolvedValueOnce(snapshot(until))
      .mockReturnValueOnce(stale.promise)
      .mockReturnValueOnce(reset.promise);
    const card = mountCard(read);
    await vi.advanceTimersByTimeAsync(0);
    expect(card.rows()[0]).toContain('冷却中 · 5 秒');
    expect(vi.getTimerCount()).toBe(1);

    card.click(refreshLabel);
    expect(card.button(refreshLabel).props['aria-busy']).toBe(true);
    card.click(resetLabel);
    expect(card.button(resetLabel).props['aria-busy']).toBe(true);
    expect(card.button(refreshLabel).props.disabled).toBe(true);
    expect(read.mock.calls).toEqual([[readInput], [readInput], [resetInput]]);

    reset.resolve(snapshot(null));
    await vi.advanceTimersByTimeAsync(0);
    expect(card.rows()[0]).toContain('未冷却');
    expect(vi.getTimerCount()).toBe(0);
    stale.resolve(snapshot(until));
    await vi.advanceTimersByTimeAsync(0);
    expect(card.rows()[0]).toContain('未冷却');
    expect(vi.getTimerCount()).toBe(0);
    expect(read.mock.calls).toEqual([[readInput], [readInput], [resetInput]]);
  });

  it('读取失败可手动恢复，关闭卡片会清掉正在运行的计时', async () => {
    const read = vi.fn<GetStatus>()
      .mockRejectedValueOnce(new Error('读取失败'))
      .mockImplementationOnce(async () => snapshot(Date.now() + 3_000));
    const card = mountCard(read);
    await vi.advanceTimersByTimeAsync(0);
    expect(card.text()).toContain('暂时读不到冷却状态，请刷新。');
    expect(vi.getTimerCount()).toBe(0);
    expect(read.mock.calls).toEqual([[readInput]]);

    card.click(refreshLabel);
    await vi.advanceTimersByTimeAsync(0);
    expect(card.text()).not.toContain('暂时读不到冷却状态');
    expect(card.rows()[0]).toContain('冷却中 · 3 秒');
    expect(vi.getTimerCount()).toBe(1);
    card.unmount();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(read.mock.calls).toEqual([[readInput], [readInput]]);
  });

  it('试用中按秒刷新，重置清除待试用并停表', async () => {
    const read = vi.fn<GetStatus>().mockImplementation(async ({ reset }) => reset ? snapshot(null) : [
      { ...primary, cooldownUntil: null, state: 'probing' },
      { ...fallback, cooldownUntil: null, state: 'half_open' },
    ]);
    const card = mountCard(read);
    await vi.advanceTimersByTimeAsync(0);
    expect(card.rows()[0]).toContain('试用中');
    expect(card.rows()[1]).toContain('待试用');
    await vi.advanceTimersByTimeAsync(1000);
    expect(read).toHaveBeenCalledTimes(2);
    card.click(resetLabel);
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenLastCalledWith(resetInput);
    expect(card.text()).not.toMatch(/试用中|待试用/);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('试用中后台轮询在途时不闪烁刷新按钮，恢复后停表', async () => {
    const poll = Promise.withResolvers<ModelRouteMemberStatus[]>();
    const read = vi.fn<GetStatus>()
      .mockResolvedValueOnce([
        { ...primary, cooldownUntil: null, state: 'probing' },
        { ...fallback, cooldownUntil: null, state: 'half_open' },
      ])
      .mockReturnValueOnce(poll.promise);
    const card = mountCard(read);
    await vi.advanceTimersByTimeAsync(0);
    expect(card.rows()[0]).toContain('试用中');
    expect(card.button(refreshLabel).props['aria-busy']).toBeFalsy();
    expect(card.rows()[1]).toContain('待试用');

    await vi.advanceTimersByTimeAsync(1000);
    expect(read).toHaveBeenCalledTimes(2);
    expect(read.mock.calls[1]).toEqual([readInput]);
    expect(card.button(refreshLabel).props['aria-busy']).toBeFalsy();
    expect(card.button(refreshLabel).props.disabled).toBe(false);
    expect(card.button(resetLabel).props.disabled).toBe(false);

    poll.resolve(snapshot(null));
    await vi.advanceTimersByTimeAsync(0);
    expect(card.rows()).toEqual([expect.stringContaining('未冷却'), expect.stringContaining('未冷却')]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('试用中后台轮询失败或返回空时保留已有状态且不报错', async () => {
    const read = vi.fn<GetStatus>()
      .mockResolvedValueOnce([
        { ...primary, cooldownUntil: null, state: 'probing' },
        { ...fallback, cooldownUntil: null, state: 'half_open' },
      ])
      .mockRejectedValueOnce(new Error('瞬时抖动'))
      .mockResolvedValueOnce(null as unknown as ModelRouteMemberStatus[]);
    const card = mountCard(read);
    await vi.advanceTimersByTimeAsync(0);
    expect(card.rows()[0]).toContain('试用中');
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(1000);
    expect(read).toHaveBeenCalledTimes(2);
    expect(card.rows()[0]).toContain('试用中');
    expect(card.rows()[1]).toContain('待试用');
    expect(card.text()).not.toContain('暂时读不到冷却状态');
    expect(card.text()).not.toContain('未能重置冷却');
    expect(card.button(refreshLabel).props['aria-busy']).toBeFalsy();
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(1000);
    expect(read).toHaveBeenCalledTimes(3);
    expect(card.rows()[0]).toContain('试用中');
    expect(card.text()).not.toContain('暂时读不到冷却状态');
    expect(vi.getTimerCount()).toBe(1);
  });

  it('详情面板手动测试状态优先于冷却/试用状态，后台轮询不闪烁且颜色走语义令牌', async () => {
    const poll = Promise.withResolvers<ModelRouteMemberStatus[]>();
    const read = vi.fn<GetStatus>()
      .mockResolvedValueOnce([
        { ...primary, cooldownUntil: null, state: 'probing', lastFailureReason: '模型限流（HTTP 429）' },
        { ...fallback, cooldownUntil: null, state: 'half_open' },
      ])
      .mockReturnValue(poll.promise);
    const primaryProbe = Promise.withResolvers<TestProviderConnectionResult>();
    const testProviderConnection = vi.fn<DesktopBridge['testProviderConnection']>(async input => {
      const modelId = typeof input === 'string' ? input : (input.modelId ?? null);
      if (modelId === primary.modelId) return primaryProbe.promise;
      return {
        ok: true, status: 'connected', providerId: primary.providerId, modelId,
        message: 'ok', latencyMs: 12, checkedAt: new Date().toISOString(),
      };
    });
    const env = new FakeBrowserEnv({ getModelRouteStatus: read, testProviderConnection });
    browserFixture.activeEnv = env;
    Object.assign(window, { setInterval, clearInterval });
    Object.assign(document, { hidden: false });
    const view = mountReactTree(
      <ModelRouteGroupDetailPane
        groups={[group]}
        group={group}
        providers={[provider]}
        modelMetadata={[]}
        onSave={async () => true}
        onSaved={() => undefined}
        onDeleted={() => undefined}
      />,
    );
    activeUnmounts.push(view.unmount);

    const button = (label: string) => {
      const [match] = findElements(view.tree, el => el.type === 'button' && extractNodeText(el) === label);
      expect(match, `找不到「${label}」按钮`).toBeDefined();
      return match!;
    };
    const memberRows = () => findElements(view.tree, el => el.type === 'li').map(extractNodeText);
    const statuses = () => findElements(view.tree, el => el.type === 'span' && el.props.role === 'status');
    const statusDots = () => findElements(view.tree, el => typeof el.props.className === 'string' && el.props.className.includes('rounded-full'));

    await vi.advanceTimersByTimeAsync(0);
    expect(memberRows()).toHaveLength(2);
    expect(memberRows()[0]).toContain('试用中');
    expect(memberRows()[1]).toContain('待试用');
    expect(statuses()).toHaveLength(2);
    expect(statuses()[0]?.props.className).toContain('text-[var(--text-secondary)]');
    expect(statuses()[0]?.props.title).toBe('模型限流（HTTP 429）');
    expect(statusDots()[0]?.props.className).toContain('bg-[var(--status-warning)]');
    expect(statusDots()[1]?.props.className).toContain('bg-[var(--text-secondary)]');

    (button('测试路由组').props.onClick as () => void)();
    await vi.advanceTimersByTimeAsync(0);
    expect(testProviderConnection).toHaveBeenCalledTimes(1);
    expect(memberRows()[0]).toContain('测试中…');
    expect(memberRows()[0]).not.toContain('试用中');

    primaryProbe.resolve({
      ok: false, status: 'failed', providerId: primary.providerId, modelId: primary.modelId,
      message: '401 鉴权失败', latencyMs: null, checkedAt: new Date().toISOString(),
    });
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(testProviderConnection).toHaveBeenCalledTimes(2);
    expect(memberRows()[0]).toContain('连接失败');
    expect(memberRows()[0]).not.toContain('试用中');
    expect(memberRows()[1]).toContain('可用 · 12 ms');
    expect(memberRows()[1]).not.toContain('待试用');
    expect(statusDots()[0]?.props.className).toContain('bg-[var(--status-danger)]');
    expect(statusDots()[1]?.props.className).toContain('bg-[var(--status-success)]');
    expect(statuses()[0]?.props.className).toContain('text-[var(--text-secondary)]');

    await vi.advanceTimersByTimeAsync(1000);
    expect(read).toHaveBeenCalledTimes(2);
    expect(button(refreshLabel).props['aria-busy']).toBeFalsy();
    expect(button(refreshLabel).props.disabled).toBe(false);
    expect(memberRows()[0]).toContain('连接失败');

    view.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});
