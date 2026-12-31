import { activeUnmounts, browserFixture, extractNodeText, FakeBrowserEnv, findElements, mountReactTree } from './plan18-stage2-ui-harness';
import { afterEach, expect, test, vi } from 'vitest';
import { extractRateLimit, isRateLimitError, RateLimitActionBar } from '../../src/renderer/src/components/common/RateLimitActionBar';
import { ErrorBanner } from '../../src/renderer/src/components/common/ErrorBanner';

afterEach(() => vi.useRealTimers());

test.each([
  ['http_429', '触发限流'],
  ['route_group_cooling', '当前路由组都在冷却中'],
])('%s 倒计时归零后仅允许手动切换', async (detail, title) => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  browserFixture.activeEnv = new FakeBrowserEnv({});
  const error = { detail, retryAfterMs: 2000, providerId: 'p', modelId: 'm' };
  expect(extractRateLimit(error)).toMatchObject({
    rateLimited: true, providerId: 'p', modelId: 'm', retryAfterMs: 2000,
    ...(detail === 'route_group_cooling' ? { kind: detail } : {}),
  });
  const change = vi.fn();
  const view = mountReactTree(<RateLimitActionBar error={error} onSwitchModel={change} />);
  activeUnmounts.push(view.unmount);
  expect(extractNodeText(view.tree)).toContain(title);
  expect(extractNodeText(view.tree)).toContain('0:02');
  await vi.advanceTimersByTimeAsync(1000);
  expect(extractNodeText(view.tree)).toContain('0:01');
  await vi.advanceTimersByTimeAsync(2000);
  expect(extractNodeText(view.tree)).toContain('现在可以重试');
  expect(change).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
  const [button] = findElements(view.tree, el => el.type === 'button');
  (button!.props.onClick as () => void)();
  expect(change).toHaveBeenCalledTimes(1);
});

test('route_group_cooling 无 retryAfterMs 时只展示标题与手动切换且不建定时器', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  browserFixture.activeEnv = new FakeBrowserEnv({});
  const error = { code: 'PROVIDER_ERROR', detail: 'route_group_cooling', retryAfterMs: null, providerId: 'p', modelId: 'm' };
  expect(isRateLimitError(error)).toBe(true);
  expect(extractRateLimit(error)).toMatchObject({ rateLimited: true, kind: 'route_group_cooling', retryAfterMs: null });
  const change = vi.fn();
  const view = mountReactTree(<RateLimitActionBar error={error} onSwitchModel={change} />);
  activeUnmounts.push(view.unmount);
  expect(extractNodeText(view.tree)).toContain('当前路由组都在冷却中');
  await vi.advanceTimersByTimeAsync(5000);
  expect(extractNodeText(view.tree)).not.toContain('后恢复');
  expect(extractNodeText(view.tree)).not.toContain('现在可以重试');
  expect(vi.getTimerCount()).toBe(0);
  expect(change).not.toHaveBeenCalled();
  const [button] = findElements(view.tree, el => el.props['data-testid'] === 'rate-limit-switch-model');
  (button!.props.onClick as () => void)();
  expect(change).toHaveBeenCalledTimes(1);
});

test('route_group_cooling 的 retryAfterMs 为 0 时提示现在可以重试且不偷跑', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  browserFixture.activeEnv = new FakeBrowserEnv({});
  const error = { code: 'PROVIDER_ERROR', detail: 'route_group_cooling', retryAfterMs: 0 };
  const change = vi.fn();
  const view = mountReactTree(<RateLimitActionBar error={error} onSwitchModel={change} />);
  activeUnmounts.push(view.unmount);
  await vi.advanceTimersByTimeAsync(0);
  expect(extractNodeText(view.tree)).toContain('当前路由组都在冷却中');
  expect(extractNodeText(view.tree)).toContain('现在可以重试');
  expect(extractNodeText(view.tree)).not.toContain('后恢复');
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(change).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

test('倒计时未归零时卸载立即清理定时器', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  browserFixture.activeEnv = new FakeBrowserEnv({});
  const error = { code: 'PROVIDER_ERROR', detail: 'route_group_cooling', retryAfterMs: 5000 };
  const change = vi.fn();
  const view = mountReactTree(<RateLimitActionBar error={error} onSwitchModel={change} />);
  await vi.advanceTimersByTimeAsync(1000);
  expect(extractNodeText(view.tree)).toContain('0:04');
  expect(vi.getTimerCount()).toBe(1);
  view.unmount();
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(change).not.toHaveBeenCalled();
});

test('ErrorBanner 通过 isRateLimitError 联动渲染 route_group_cooling 操作条并支持手动切模', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  browserFixture.activeEnv = new FakeBrowserEnv({});
  const error = { code: 'PROVIDER_ERROR', detail: 'route_group_cooling', retryAfterMs: 2000, message: '路由组成员都在冷却中' };
  expect(isRateLimitError(error)).toBe(true);
  expect(isRateLimitError({ code: 'PROVIDER_ERROR', detail: 'http_500', message: '上游服务错误' })).toBe(false);
  const change = vi.fn();
  const view = mountReactTree(<ErrorBanner error={error} onSwitchModel={change} />);
  activeUnmounts.push(view.unmount);
  expect(findElements(view.tree, el => el.props['data-testid'] === 'rate-limit-action-bar')).toHaveLength(1);
  expect(extractNodeText(view.tree)).toContain('当前路由组都在冷却中');
  expect(extractNodeText(view.tree)).toContain('0:02');
  expect(extractNodeText(view.tree)).not.toContain('请检查设置中的供应商地址');
  const [button] = findElements(view.tree, el => el.props['data-testid'] === 'rate-limit-switch-model');
  (button!.props.onClick as () => void)();
  expect(change).toHaveBeenCalledTimes(1);

  const nonLimit = mountReactTree(
    <ErrorBanner error={{ code: 'PROVIDER_ERROR', detail: 'http_500', message: '上游服务错误' }} onSwitchModel={change} />,
  );
  activeUnmounts.push(nonLimit.unmount);
  expect(findElements(nonLimit.tree, el => el.props['data-testid'] === 'rate-limit-action-bar')).toHaveLength(0);
  expect(extractNodeText(nonLimit.tree)).toContain('请检查设置中的供应商地址');
});
