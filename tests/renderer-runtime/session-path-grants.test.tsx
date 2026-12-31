import {
  activeUnmounts, browserFixture, extractNodeText, FakeBrowserEnv, findElements, mountReactTree, textOf,
} from './plan18-stage2-ui-harness';
import React from 'react';
import { renderToString } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import type { ApprovalRequest, ExternalPathCandidate, PermissionMode, SessionPathGrant } from '@shared/contracts';
import { ApprovalBanner } from '../../src/renderer/src/components/chat/ApprovalBanner';
import { Composer } from '../../src/renderer/src/components/chat/Composer';
import { SessionGrantsCapsule } from '../../src/renderer/src/components/chat/SessionGrantsCapsule';
import { useSessionPathGrants } from '../../src/renderer/src/hooks/useSessionPathGrants';

const stamp = '2026-12-04T00:00:00.000Z';
const externalPath = 'F:\\参考项目\\草稿.md';
const externalRoot = 'F:\\参考项目';
const sensitivePath = 'F:\\私人目录\\秘密.txt';

function request(overrides: Partial<ApprovalRequest> = {}): ApprovalRequest {
  return {
    id: 'approval', sessionId: 'first', turnId: 'turn', callId: 'call',
    action: {
      sessionId: 'first', turnId: 'turn', callId: 'call', actionType: 'edit', toolName: 'edit_file',
      normalizedPath: externalPath, command: null, args: [], cwd: null, beforeContentHash: null,
      afterContentHash: null, envPolicy: null, actionDigest: 'hash',
    },
    summary: '修改草稿', consequence: '将修改文件', isProtectedPath: false, isCrossWorkspace: true,
    sendsToModel: false, requestedAt: stamp, expiresAt: stamp, pathTier: 'L2',
    grantScopeRoot: externalRoot, grantAccess: 'rw', allowPermanentGrant: true,
    ...overrides,
  };
}

function grant(overrides: Partial<SessionPathGrant> = {}): SessionPathGrant {
  return { root: externalRoot, access: 'rw', tier: 'L2', singleTarget: false, grantedAt: stamp, inheritedFrom: null, ...overrides };
}

function defer<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

async function flush(mounted: ReturnType<typeof mountReactTree>) {
  for (let step = 0; step < 6; step += 1) await Promise.resolve();
  mounted.flush();
}

function buttons(tree: React.ReactNode, label?: string) {
  return findElements(tree, (element) => element.type === 'button' && (
    label === undefined || element.props['aria-label'] === label || extractNodeText(element.props.children as React.ReactNode) === label
  ));
}

function click(mounted: ReturnType<typeof mountReactTree>, label: string, count = 1) {
  const button = buttons(mounted.tree, label)[0];
  expect(button, label).toBeDefined();
  expect(button.props.disabled, label).not.toBe(true);
  const onClick = button.props.onClick as (event: { defaultPrevented: boolean }) => void;
  for (let index = 0; index < count; index += 1) onClick({ defaultPrevented: false });
}

const noop = () => undefined;

function SessionSurface({ id, draft, mode = 'full' }: { id: string | null; draft: string; mode?: PermissionMode }) {
  const controller = useSessionPathGrants(id);
  return (
    <>
      <SessionGrantsCapsule key={id} controller={controller} />
      <Composer
        sessionId={id} draft={draft} pathGrants={controller} onDraftChange={noop} onSend={noop}
        permissionMode={mode} onPermissionModeChange={noop} providers={[]} modelMetadata={[]}
        selectedProviderId={null} selectedModelId={null} onSelectModel={noop} reasoningEffort={null}
        onReasoningEffortChange={noop} reasoningSliderEffect="stars" reducedMotion onOpenProviderSettings={noop}
      />
    </>
  );
}

it('四个审批选择分别提交明确范围，失败可重试且连点只提交一次', async () => {
  const attempt = defer<void>();
  const onRespond = vi.fn<React.ComponentProps<typeof ApprovalBanner>['onRespond']>()
    .mockReturnValueOnce(attempt.promise).mockResolvedValue(undefined);
  const mounted = mountReactTree(<ApprovalBanner request={request()} onRespond={onRespond} />);
  activeUnmounts.push(mounted.unmount);
  expect(buttons(mounted.tree).map((item) => extractNodeText(item.props.children as React.ReactNode))).toEqual([
    '拒绝', '仅本次', '本会话允许 参考项目', '加入永久白名单（读写）',
  ]);
  expect(buttons(mounted.tree).filter((item) => String(item.props.className).includes('control-stamp'))
    .map((item) => extractNodeText(item.props.children as React.ReactNode))).toEqual(['仅本次']);
  expect(buttons(mounted.tree, '仅本次')[0]?.props.className).not.toContain('control-secondary');
  expect(buttons(mounted.tree, '拒绝')[0]?.props.className).toContain('text-[var(--status-danger)]');
  click(mounted, '本会话允许 参考项目', 2);
  mounted.flush();
  expect(onRespond).toHaveBeenCalledExactlyOnceWith('approval', 'approved', null, 'session');
  expect(buttons(mounted.tree).every((button) => button.props.disabled === true)).toBe(true);

  attempt.reject(new Error('内部错误信息'));
  await flush(mounted);
  expect(extractNodeText(mounted.tree)).toContain('未能提交审批');
  expect(extractNodeText(mounted.tree)).not.toContain('内部错误信息');
  click(mounted, '本会话允许 参考项目');
  await flush(mounted);
  expect(onRespond).toHaveBeenNthCalledWith(2, 'approval', 'approved', null, 'session');
  expect(extractNodeText(mounted.tree)).not.toContain('未能提交审批');
  click(mounted, '仅本次');
  await flush(mounted);
  click(mounted, '加入永久白名单（读写）');
  await flush(mounted);
  click(mounted, '拒绝');
  await flush(mounted);
  expect(onRespond.mock.calls.slice(2)).toEqual([
    ['approval', 'approved', null, 'once'], ['approval', 'approved', null, 'permanent'], ['approval', 'denied', null],
  ]);
});

it('高敏审批仅允许单目标或本次，长差异保留末行并支持键盘滚动', () => {
  const lines = Array.from({ length: 40 }, (_, index) => `+ 第 ${index + 1} 行`).join('\n');
  const highSensitivity = request({ pathTier: 'L1', isProtectedPath: true, allowPermanentGrant: false,
    grantScopeRoot: sensitivePath, consequence: `写入前核对\n\n---FILE_PREVIEW---\n- 原文\n${lines}` });
  const html = renderToString(<ApprovalBanner request={highSensitivity} onRespond={async () => undefined} />);
  expect(html).toContain('高敏路径');
  expect(html).toContain('仅本次');
  expect(html).toContain('本会话允许此目标');
  expect(html).not.toContain('加入永久白名单');
  expect(html).toContain('aria-label="文件更改预览" tabindex="0"');
  expect(html).toContain('- 原文');
  expect(html).toContain('+ 第 40 行');
  const readOnlyHtml = renderToString(<ApprovalBanner request={request({ grantAccess: 'ro' })} onRespond={async () => undefined} />);
  expect(textOf(readOnlyHtml)).toContain('加入永久白名单（只读）');
});

it('输入台防抖只送五个绝对路径，宿主确认后才建议，并通过点击放行与撤销', async () => {
  let grants: SessionPathGrant[] = [];
  const pendingGrant = defer<SessionPathGrant[]>();
  const list = vi.fn(async () => grants);
  const inspect = vi.fn(async ({ paths }: { paths: string[] }) => grants.length ? [] : [{ targetPath: paths[0]!, root: externalRoot, allowReadOnly: false }]);
  const onGrant = vi.fn(() => pendingGrant.promise);
  const revoke = vi.fn(async () => (grants = []));
  const env = new FakeBrowserEnv({ listSessionGrants: list, inspectExternalPaths: inspect, grantSessionPath: onGrant, revokeSessionGrant: revoke });
  browserFixture.activeEnv = env;
  const draft = `请看路径 \`${externalPath}\` ${sensitivePath} /三/文件 /四/文件 /五/文件 /六/文件 https://example.test/a`;
  const mounted = mountReactTree(<SessionSurface id={null} draft={draft} />);
  activeUnmounts.push(mounted.unmount);
  env.flushTimers(300);
  await flush(mounted);
  expect(inspect).not.toHaveBeenCalled();
  mounted.update(<SessionSurface id="first" draft={draft} />);
  env.flushTimers(299);
  await flush(mounted);
  expect(inspect).not.toHaveBeenCalled();
  env.flushTimers(300);
  await flush(mounted);
  expect(inspect).toHaveBeenCalledExactlyOnceWith({ sessionId: 'first', paths: [externalPath, sensitivePath, '/三/文件', '/四/文件', '/五/文件'] });
  expect(extractNodeText(mounted.tree)).not.toContain(sensitivePath);
  expect(buttons(mounted.tree, '本会话只读')).toHaveLength(0);
  expect(onGrant).not.toHaveBeenCalled();

  click(mounted, '本会话允许读写', 2);
  mounted.flush();
  expect(onGrant).toHaveBeenCalledExactlyOnceWith({ sessionId: 'first', targetPath: externalPath, access: 'rw' });
  expect(buttons(mounted.tree, '本会话允许读写')[0].props.disabled).toBe(true);
  pendingGrant.resolve(grants = [grant()]);
  await flush(mounted);
  expect(buttons(mounted.tree, '本会话允许读写')).toHaveLength(0);
  click(mounted, '临时放行 1 项');
  await flush(mounted);
  expect(list).toHaveBeenCalledWith('first');
  click(mounted, `撤销 ${externalRoot}`);
  await flush(mounted);
  expect(revoke).toHaveBeenCalledExactlyOnceWith({ sessionId: 'first', root: externalRoot, inheritedFrom: null });
  expect(buttons(mounted.tree, '临时放行 1 项')).toHaveLength(0);
});

it('会话切换隔离旧候选与旧状态，严格档可拒绝建议或重试只读授权', async () => {
  const oldList = defer<SessionPathGrant[]>();
  const oldInspect = defer<ExternalPathCandidate[]>();
  const list = vi.fn((id: string) => id === 'first' ? oldList.promise : Promise.resolve([]));
  const inspect = vi.fn(async ({ sessionId }: { sessionId: string }) => sessionId === 'first' ? oldInspect.promise : [
    { targetPath: '/当前/报告', root: '/当前', allowReadOnly: true },
    { targetPath: '/另外/报告', root: '/另外', allowReadOnly: true },
  ]);
  const onGrant = vi.fn().mockRejectedValueOnce(new Error('内部错误')).mockResolvedValueOnce([]);
  const env = new FakeBrowserEnv({ listSessionGrants: list, inspectExternalPaths: inspect, grantSessionPath: onGrant });
  browserFixture.activeEnv = env;
  const mounted = mountReactTree(<SessionSurface id="first" draft={externalPath} />);
  activeUnmounts.push(mounted.unmount);
  env.flushTimers(300);
  await flush(mounted);
  expect(inspect).toHaveBeenCalledWith({ sessionId: 'first', paths: [externalPath] });
  expect(list).toHaveBeenCalledWith('first');
  mounted.update(<SessionSurface id="second" draft="/当前/报告 /另外/报告" mode="ask" />);
  env.flushTimers(300);
  await flush(mounted);
  oldList.resolve([grant()]);
  oldInspect.resolve([{ targetPath: externalPath, root: externalRoot, allowReadOnly: false }]);
  await flush(mounted);
  expect(extractNodeText(mounted.tree)).not.toContain(externalRoot);
  expect(buttons(mounted.tree, '临时放行 1 项')).toHaveLength(0);
  expect(buttons(mounted.tree, '本会话读写')).toHaveLength(2);
  click(mounted, '收起此路径建议');
  mounted.flush();
  expect(buttons(mounted.tree, '本会话只读')).toHaveLength(1);
  expect(onGrant).not.toHaveBeenCalled();
  click(mounted, '本会话只读');
  await flush(mounted);
  expect(extractNodeText(mounted.tree)).toContain('未能放行此路径');
  expect(extractNodeText(mounted.tree)).not.toContain('内部错误');
  click(mounted, '本会话只读');
  await flush(mounted);
  expect(onGrant).toHaveBeenCalledTimes(2);
  expect(onGrant).toHaveBeenLastCalledWith({ sessionId: 'second', targetPath: '/另外/报告', access: 'ro' });
});

it('来自父会话的放行可取消撤销、确认后显式带来源，剩余项可全部撤销', async () => {
  const own = grant({ root: '/单个目标', access: 'ro', singleTarget: true, tier: 'L1' });
  let grants = [grant({ inheritedFrom: 'parent' }), own];
  const revoke = vi.fn(async () => (grants = [own]));
  const clear = vi.fn(async () => (grants = []));
  const env = new FakeBrowserEnv({ listSessionGrants: async () => grants, revokeSessionGrant: revoke, clearSessionGrants: clear });
  browserFixture.activeEnv = env;
  const mounted = mountReactTree(<SessionSurface id="child" draft="" />);
  activeUnmounts.push(mounted.unmount);
  await flush(mounted);
  click(mounted, '临时放行 2 项');
  await flush(mounted);
  click(mounted, `撤销 ${externalRoot}`);
  mounted.flush();
  expect(extractNodeText(mounted.tree)).toContain('来源会话及沿用该放行的其他会话');
  expect(findElements(mounted.tree, (element) => element.props['aria-label'] === '临时放行')).toHaveLength(1);
  click(mounted, '取消');
  mounted.flush();
  expect(revoke).not.toHaveBeenCalled();
  click(mounted, `撤销 ${externalRoot}`);
  mounted.flush();
  click(mounted, '确认撤销');
  await flush(mounted);
  expect(revoke).toHaveBeenCalledExactlyOnceWith({ sessionId: 'child', root: externalRoot, inheritedFrom: 'parent' });
  expect(buttons(mounted.tree, '临时放行 1 项')).toHaveLength(1);
  click(mounted, '全部撤销');
  mounted.flush();
  click(mounted, '确认撤销');
  await flush(mounted);
  expect(clear).toHaveBeenCalledExactlyOnceWith('child');
  expect(buttons(mounted.tree, '临时放行 1 项')).toHaveLength(0);
});
