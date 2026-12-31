import {
  activeUnmounts, browserFixture, extractNodeText, FakeBrowserEnv, findElements, mountReactTree,
} from './plan18-stage2-ui-harness';
import { afterEach, expect, it, vi } from 'vitest';
import { getLocale, setActiveLocale, t } from '@shared/i18n/index.js';
import { createBridgeErrorPayload } from '@shared/bridge-error';
import { ErrorBanner } from '@renderer/components/common/ErrorBanner';
import { formatErrorMessage, normalizeBridgeError } from '@renderer/services/host-bridge';

const initialLocale = getLocale();
afterEach(() => setActiveLocale(initialLocale));

it.each(['zh-CN', 'en-US'] as const)('%s 旧桥接和普通错误补齐恢复建议', locale => {
  setActiveLocale(locale);
  browserFixture.activeEnv = new FakeBrowserEnv({});
  for (const [error, category] of [
    [Error('SQLITE_BUSY'), 'sqlite_busy'], [Error('ENOSPC'), 'disk_full'],
    [{ category: 'network_proxy', message: 'offline' }, 'network_proxy'],
    [normalizeBridgeError(createBridgeErrorPayload({
      code: 'PROVIDER_ERROR', message: 'failed', recoverable: false, detail: 'http_401',
    })), 'auth'],
    [{ code: 'PROVIDER_ERROR', detail: 'http_429' }, 'rate_limit'],
    [{ code: 'ABORTED', message: 'stop' }, 'cancelled'],
  ] as const) {
    const view = mountReactTree(<ErrorBanner error={error} />);
    activeUnmounts.push(view.unmount);
    const [body] = findElements(view.tree, el => String(el.props.className).includes('select-text'));
    expect(extractNodeText(body!)).toContain(t(`errors.hint.${category}`));
    expect(extractNodeText(body!)).toContain(t(`errors.recovery.${category}`));
    expect(findElements(view.tree, el => String(el.props.className).includes('select-none')).length).toBeGreaterThan(0);
  }
});

it('优先使用宿主文案，详情可折叠，复制失败后可关闭', async () => {
  const copyText = vi.fn().mockRejectedValue(new Error('denied'));
  const env = new FakeBrowserEnv({ copyText });
  browserFixture.activeEnv = env;
  const dismiss = vi.fn();
  const error = { message: 'ENOSPC', displayMessage: '宿主摘要', actionHint: '宿主建议', detail: '详情 Bearer hidden' };
  const view = mountReactTree(<ErrorBanner error={error} onDismiss={dismiss} />);
  activeUnmounts.push(view.unmount);
  const click = (prop: string, value: unknown) => {
    const [button] = findElements(view.tree, el => el.type === 'button' && el.props[prop] === value);
    (button!.props.onClick as () => void)();
    view.flush();
  };
  expect(extractNodeText(view.tree)).toContain('宿主摘要');
  expect(extractNodeText(view.tree)).toContain('宿主建议');
  click('aria-expanded', false);
  expect(extractNodeText(view.tree)).toContain('详情 Bearer [REDACTED]');
  click('aria-expanded', true);
  expect(findElements(view.tree, el => el.type === 'pre')).toHaveLength(0);
  click('aria-label', t('workbench.errorBannerCopyError'));
  await view.settle(env);
  expect(copyText).toHaveBeenCalledTimes(1);
  expect(copyText.mock.calls[0]![0]).not.toContain('hidden');
  expect(extractNodeText(view.tree)).toContain(t('workbench.errorBannerCopyFailed'));
  click('aria-label', t('workbench.errorBannerDismiss'));
  expect(dismiss).toHaveBeenCalledTimes(1);
});

it('ENOSPC 展示本地化摘要时，展开详情与复制仍保留原始错误原因与路径', async () => {
  const copyText = vi.fn().mockResolvedValue(undefined);
  const env = new FakeBrowserEnv({ copyText });
  browserFixture.activeEnv = env;
  setActiveLocale('zh-CN');
  const rawMessage = 'ENOSPC: no space left on device, write "F:/data/sessions/abc.db"';
  const view = mountReactTree(<ErrorBanner error={new Error(rawMessage)} />);
  activeUnmounts.push(view.unmount);

  expect(extractNodeText(view.tree)).toContain(t('errors.recovery.disk_full'));
  const [expandButton] = findElements(view.tree, el => el.type === 'button' && el.props['aria-expanded'] === false);
  expect(expandButton, '被概括文案替换时原始原因必须有展开入口').toBeDefined();
  (expandButton!.props.onClick as () => void)();
  view.flush();
  expect(extractNodeText(view.tree)).toContain(rawMessage);

  const [copyButton] = findElements(view.tree, el => el.props['aria-label'] === t('workbench.errorBannerCopyError'));
  (copyButton!.props.onClick as () => void)();
  await view.settle(env);
  expect(copyText).toHaveBeenCalledTimes(1);
  expect(copyText.mock.calls[0]![0]).toContain(t('errors.recovery.disk_full'));
  expect(copyText.mock.calls[0]![0]).toContain(rawMessage);
});

it('route_group_cooling 不重复展示 hint，专属 code 的 actionHint 与具体原因不被通用分类覆盖', () => {
  setActiveLocale('zh-CN');
  browserFixture.activeEnv = new FakeBrowserEnv({});
  const cooling = mountReactTree(
    <ErrorBanner error={{ code: 'PROVIDER_ERROR', message: 'route cooling 429', detail: 'route_group_cooling', retryAfterMs: 5000 }} />,
  );
  activeUnmounts.push(cooling.unmount);
  const coolingText = extractNodeText(cooling.tree);
  expect(coolingText).toContain('route cooling');
  expect(coolingText).not.toContain(t('workbench.hostBridgeProviderHint'));
  expect(coolingText).not.toContain(t('errors.hint.rate_limit'));

  for (const record of [
    { code: 'LEASE_CONFLICT', message: '会话租约被其他进程持有' },
    { code: 'LEASE_CONFLICT', category: 'conflict', message: '会话租约被其他进程持有' },
  ]) {
    const formatted = formatErrorMessage(record);
    expect(formatted.actionHint).toBe(t('workbench.hostBridgeSessionBusyHint'));
    expect(formatted.actionHint).not.toBe(t('errors.hint.conflict'));
  }

  const denied = formatErrorMessage({ code: 'APPROVAL_DENIED', message: '用户拒绝了删除 config.json' });
  expect(denied.message).toContain('用户拒绝了删除 config.json');
  expect(denied.actionHint).toBe(t('workbench.hostBridgePermissionDeniedHint'));

  const secretDetail = formatErrorMessage({ message: 'ENOSPC', detail: 'failure {"apiKey":"secretDetail999"} password=pwSecret77' });
  expect(secretDetail.detail).not.toContain('secretDetail999');
  expect(secretDetail.detail).not.toContain('pwSecret77');
});

it('VALIDATION_ERROR 且 recoverable=false 时禁止附带通用重试建议（含 detail 含 database is locked/ENOSPC）', () => {
  for (const locale of ['zh-CN', 'en-US'] as const) {
    setActiveLocale(locale);
    browserFixture.activeEnv = new FakeBrowserEnv({});
    const payload = normalizeBridgeError(createBridgeErrorPayload({
      code: 'VALIDATION_ERROR',
      message: locale === 'zh-CN' ? '文件已恢复并核对一致，请勿重复执行恢复' : 'The file was restored and verified. Do not restore it again.',
      recoverable: false,
      detail: 'database is locked; ENOSPC',
    }));
    const formatted = formatErrorMessage(payload);
    expect(formatted.actionHint).toBeNull();
    const view = mountReactTree(<ErrorBanner error={payload} />);
    activeUnmounts.push(view.unmount);
    const text = extractNodeText(view.tree);
    expect(text).not.toContain(t('workbench.hostBridgeInvalidInputHint'));
    expect(text).not.toContain(t('errors.hint.sqlite_busy'));
    expect(text).not.toContain(t('errors.hint.disk_full'));

    const retryable = formatErrorMessage({ code: 'VALIDATION_ERROR', message: 'invalid input', recoverable: true });
    expect(retryable.actionHint).toBe(t('workbench.hostBridgeInvalidInputHint'));

    const authErr = formatErrorMessage(normalizeBridgeError(createBridgeErrorPayload({
      code: 'PROVIDER_ERROR', message: 'failed', recoverable: false, detail: 'http_401',
    })));
    expect(authErr.actionHint).toBe(t('errors.hint.auth'));
  }
});
