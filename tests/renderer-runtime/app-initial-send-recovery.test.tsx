import type * as ReactModule from 'react';
import { describe, expect, it, vi } from 'vitest';
import type {
  CollaborationSelection,
  RunEvent,
  Session,
  SessionDetail,
} from '../../src/shared/contracts';
import { runHeadlessAppScenario } from './_helpers/headless-app-harness';

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof ReactModule>('react');
  const { createMockedReactModule } = await import('./_helpers/headless-react-harness');
  return createMockedReactModule(actual);
});

describe('App 首发失败恢复与挂载接管', () => {
  it('App 首发入口在接管前 createSession 失败重挂、接管后首次 ensureSessionEvents 拒绝及并发他轮抢先落库时均正确恢复正文、附件与错误横幅', async () => {
    await runHeadlessAppScenario(
      async ({
        loadFreshAppModules,
        createDeferred,
        makeSession,
        makeEmptyDetail,
        flushMicrotasks,
        mountHeadlessApp,
      }) => {
      // Scenario A1：经真实 <Composer> clearForSubmit -> onSendAttachments 提交并伴随根重挂 → 重挂后工作目录尚未就绪时不提前消费恢复，待宿主目录就绪后自动恢复正文、真实附件与报错
      const modsA1 = await loadFreshAppModules();
      const deferredCreateA = createDeferred<Session>();
      const deferredAppInfoA2 = createDeferred<Record<string, unknown>>();
      const appA1 = mountHeadlessApp(modsA1, {
        createSession: async () => deferredCreateA.promise,
      });
      await appA1.drain();
      const handleA1 = appA1.getNewSessionHandle();
      expect(handleA1).not.toBeNull();
      await handleA1!.addAttachmentPaths(['/ws/pre-fail.txt']);
      await appA1.drain();
      expect(appA1.getNewSessionAttachmentPaths()).toEqual(['/ws/pre-fail.txt']);
      (appA1.findNewSessionInlineInput()!.props.onChange as (next: string) => void)('接管前失败正文');
      await appA1.drain();
      const sendBtnA1 = appA1.findNewSessionSendButton();
      expect(sendBtnA1).not.toBeNull();
      expect(sendBtnA1!.props.disabled).toBe(false);
      (sendBtnA1!.props.onClick as () => void)();
      await flushMicrotasks(12);
      appA1.unmount();

      const appA2 = mountHeadlessApp(modsA1, {
        getAppInfo: async () => deferredAppInfoA2.promise,
        createSession: async () => deferredCreateA.promise,
      });
      await appA2.drain();

      deferredCreateA.reject(new Error('Simulated createSession pre-takeover failure'));
      await flushMicrotasks(16);
      await appA2.drain();
      expect(appA2.findNewSessionInlineInput()?.props.value).toBe('');
      expect(appA2.getNewSessionAttachmentPaths()).toEqual([]);

      deferredAppInfoA2.resolve({
        version: '0.1.0',
        platform: 'win32',
        dataDir: '/data',
        defaultWorkspace: '/ws',
        defaultWorkspaceDir: '/ws',
        isTestMode: false,
      });
      await flushMicrotasks(16);
      await appA2.drain();
      const inlineA2 = appA2.findNewSessionInlineInput();
      const bannerA2 = appA2.findNewSessionErrorBanner();
      expect(inlineA2?.props.value).toBe('接管前失败正文');
      expect(appA2.getNewSessionAttachmentPaths()).toEqual(['/ws/pre-fail.txt']);
      expect((bannerA2?.props.error as Error)?.message).toBe(
        'Simulated createSession pre-takeover failure',
      );
      appA2.unmount();

      // Scenario A2：重挂后输入第二份草稿并挂入附件，再遇首发失败并手动关闭横幅 → 先清空第二份正文时因附件仍在仍延迟恢复；移除第二个草稿的最后一个附件后自动恢复首发原稿与附件且已关闭横幅不再重弹
      const modsA2 = await loadFreshAppModules();
      const deferredCreateA2 = createDeferred<Session>();
      const appA2First = mountHeadlessApp(modsA2, {
        createSession: async () => deferredCreateA2.promise,
      });
      await appA2First.drain();
      await appA2First.getNewSessionHandle()!.addAttachmentPaths(['/ws/pre-fail-2.txt']);
      await appA2First.drain();
      (appA2First.findNewSessionInlineInput()!.props.onChange as (next: string) => void)('首发未接管原稿');
      await appA2First.drain();
      (appA2First.findNewSessionSendButton()!.props.onClick as () => void)();
      await flushMicrotasks(12);
      appA2First.unmount();

      const appA2Remount = mountHeadlessApp(modsA2, {
        createSession: async () => deferredCreateA2.promise,
      });
      await appA2Remount.drain();
      await appA2Remount.getNewSessionHandle()!.addAttachmentPaths(['/ws/second-draft-att.txt']);
      await appA2Remount.drain();
      (appA2Remount.findNewSessionInlineInput()!.props.onChange as (next: string) => void)(
        '重挂后第二份新草稿',
      );
      await appA2Remount.drain();

      deferredCreateA2.reject(new Error('Simulated second-draft race failure'));
      await flushMicrotasks(16);
      await appA2Remount.drain();
      expect(appA2Remount.findNewSessionInlineInput()!.props.value).toBe('重挂后第二份新草稿');
      expect(appA2Remount.getNewSessionAttachmentPaths()).toEqual(['/ws/second-draft-att.txt']);
      const bannerA2Remount = appA2Remount.findNewSessionErrorBanner();
      expect((bannerA2Remount?.props.error as Error)?.message).toBe(
        'Simulated second-draft race failure',
      );
      (bannerA2Remount!.props.onDismiss as () => void)();
      await appA2Remount.drain();
      expect(appA2Remount.findNewSessionErrorBanner()).toBeNull();

      (appA2Remount.findNewSessionInlineInput()!.props.onChange as (next: string) => void)('');
      await appA2Remount.drain();
      expect(appA2Remount.findNewSessionInlineInput()!.props.value).toBe('');
      expect(appA2Remount.getNewSessionAttachmentPaths()).toEqual(['/ws/second-draft-att.txt']);

      appA2Remount.removeNewSessionAttachment(0);
      await flushMicrotasks(12);
      await appA2Remount.drain();
      expect(appA2Remount.findNewSessionInlineInput()!.props.value).toBe('首发未接管原稿');
      expect(appA2Remount.getNewSessionAttachmentPaths()).toEqual(['/ws/pre-fail-2.txt']);
      expect(appA2Remount.findNewSessionErrorBanner()).toBeNull();
      appA2Remount.unmount();

      // Scenario A3：首发在重挂后失败、第二份草稿点击真实发送按钮触发 clearForSubmit() 且第二次 createSession 悬而未决 → 等待接管期间绝不提前消费首发恢复队列；接管后切回新建会话仍完整取回首发原稿与附件
      const modsA3 = await loadFreshAppModules();
      const deferredCreateA3First = createDeferred<Session>();
      const deferredCreateA3Second = createDeferred<Session>();
      const sessA3Second = makeSession('sess_a3_second', 'second-send');
      let createCallsA3 = 0;
      const appA3First = mountHeadlessApp(modsA3, {
        createSession: async () => {
          createCallsA3 += 1;
          return deferredCreateA3First.promise;
        },
      });
      await appA3First.drain();
      await appA3First.getNewSessionHandle()!.addAttachmentPaths(['/ws/pre-fail-a3.txt']);
      await appA3First.drain();
      (appA3First.findNewSessionInlineInput()!.props.onChange as (next: string) => void)('首发原稿A3');
      await appA3First.drain();
      (appA3First.findNewSessionSendButton()!.props.onClick as () => void)();
      await flushMicrotasks(12);
      appA3First.unmount();

      const appA3Remount = mountHeadlessApp(modsA3, {
        createSession: async () => {
          createCallsA3 += 1;
          return createCallsA3 === 1
            ? deferredCreateA3First.promise
            : deferredCreateA3Second.promise;
        },
        getSession: async () => makeEmptyDetail(sessA3Second),
      });
      await appA3Remount.drain();
      (appA3Remount.findNewSessionInlineInput()!.props.onChange as (next: string) => void)(
        '第二份待发草稿A3',
      );
      await appA3Remount.drain();

      deferredCreateA3First.reject(new Error('Simulated first draft pre-takeover fail A3'));
      await flushMicrotasks(16);
      await appA3Remount.drain();
      const bannerA3 = appA3Remount.findNewSessionErrorBanner();
      expect((bannerA3?.props.error as Error)?.message).toBe(
        'Simulated first draft pre-takeover fail A3',
      );
      (bannerA3!.props.onDismiss as () => void)();
      await appA3Remount.drain();

      // 用真实 <Composer> 发送按钮发送第二份草稿：clearForSubmit() 同步清稿，此时第二次 createSession 仍处于 pending
      (appA3Remount.findNewSessionSendButton()!.props.onClick as () => void)();
      await flushMicrotasks(12);
      await appA3Remount.drain();
      expect(createCallsA3).toBe(2);
      expect(appA3Remount.findNewSessionComposer()!.props.draft).toBe('');
      expect(appA3Remount.getNewSessionAttachmentPaths()).toEqual([]);

      // 第二次会话创建成功并接管后，经侧栏回到新建会话页，被保护的首发原稿与附件应完整恢复且已关闭横幅不再重弹
      deferredCreateA3Second.resolve(sessA3Second);
      await flushMicrotasks(16);
      await appA3Remount.drain();
      expect(appA3Remount.findActiveComposer()).not.toBeNull();

      appA3Remount.triggerNewSessionFromSidebar();
      await appA3Remount.drain();
      expect(appA3Remount.findNewSessionInlineInput()!.props.value).toBe('首发原稿A3');
      expect(appA3Remount.getNewSessionAttachmentPaths()).toEqual(['/ws/pre-fail-a3.txt']);
      expect(appA3Remount.findNewSessionErrorBanner()).toBeNull();
      appA3Remount.unmount();

      // Scenario A4：同一挂载的 App 在 createSession 期间切换到已有会话 → 不在已有会话上弹出错误或串入草稿，切回新建会话页后完整恢复原稿、附件与报错
      const modsA4 = await loadFreshAppModules();
      const deferredCreateA4 = createDeferred<Session>();
      const existingSessA4 = makeSession('sess_existing_a4', 'existing-a4');
      const appA4 = mountHeadlessApp(modsA4, {
        listSessions: async () => [existingSessA4],
        getSession: async (sid: string) =>
          sid === existingSessA4.id ? makeEmptyDetail(existingSessA4) : null,
        createSession: async () => deferredCreateA4.promise,
      });
      await appA4.drain();
      await appA4.getNewSessionHandle()!.addAttachmentPaths(['/ws/switch-fail.txt']);
      await appA4.drain();
      (appA4.findNewSessionInlineInput()!.props.onChange as (next: string) => void)('切会话未接管原稿');
      await appA4.drain();
      (appA4.findNewSessionSendButton()!.props.onClick as () => void)();
      await flushMicrotasks(12);

      appA4.triggerSelectSessionFromSidebar(existingSessA4.id);
      await appA4.drain();
      expect(appA4.findActiveComposer()).not.toBeNull();

      deferredCreateA4.reject(new Error('Simulated switch-session create failure'));
      await flushMicrotasks(16);
      await appA4.drain();
      expect(appA4.findActiveErrorBanner()).toBeNull();
      expect(appA4.findActiveInlineInput()!.props.value).toBe('');
      expect(appA4.getActiveAttachmentPaths()).toEqual([]);

      appA4.triggerNewSessionFromSidebar();
      await appA4.drain();
      expect(appA4.findNewSessionInlineInput()!.props.value).toBe('切会话未接管原稿');
      expect(appA4.getNewSessionAttachmentPaths()).toEqual(['/ws/switch-fail.txt']);
      expect((appA4.findNewSessionErrorBanner()?.props.error as Error)?.message).toBe(
        'Simulated switch-session create failure',
      );
      appA4.unmount();

      // Scenario A5：两次根重挂后两份未受理发送先后迟到失败 → 按 FIFO 队列依次保留并逐条恢复，互不覆盖
      const modsA5 = await loadFreshAppModules();
      const deferredCreateA5First = createDeferred<Session>();
      const deferredCreateA5Second = createDeferred<Session>();
      let createCallsA5 = 0;
      const appA5First = mountHeadlessApp(modsA5, {
        createSession: async () => {
          createCallsA5 += 1;
          return createCallsA5 === 1
            ? deferredCreateA5First.promise
            : deferredCreateA5Second.promise;
        },
      });
      await appA5First.drain();
      await appA5First.getNewSessionHandle()!.addAttachmentPaths(['/ws/dual-1.txt']);
      await appA5First.drain();
      (appA5First.findNewSessionInlineInput()!.props.onChange as (next: string) => void)('双失败原稿1');
      await appA5First.drain();
      (appA5First.findNewSessionSendButton()!.props.onClick as () => void)();
      await flushMicrotasks(12);
      appA5First.unmount();

      const appA5Second = mountHeadlessApp(modsA5, {
        createSession: async () => {
          createCallsA5 += 1;
          return createCallsA5 === 1
            ? deferredCreateA5First.promise
            : deferredCreateA5Second.promise;
        },
      });
      await appA5Second.drain();
      await appA5Second.getNewSessionHandle()!.addAttachmentPaths(['/ws/dual-2.txt']);
      await appA5Second.drain();
      (appA5Second.findNewSessionInlineInput()!.props.onChange as (next: string) => void)('双失败原稿2');
      await appA5Second.drain();
      (appA5Second.findNewSessionSendButton()!.props.onClick as () => void)();
      await flushMicrotasks(12);
      appA5Second.unmount();

      deferredCreateA5First.reject(new Error('Delayed create fail 1'));
      deferredCreateA5Second.reject(new Error('Delayed create fail 2'));
      await flushMicrotasks(16);

      const appA5Third = mountHeadlessApp(modsA5, {});
      await appA5Third.drain();
      expect(appA5Third.findNewSessionInlineInput()!.props.value).toBe('双失败原稿1');
      expect(appA5Third.getNewSessionAttachmentPaths()).toEqual(['/ws/dual-1.txt']);
      expect((appA5Third.findNewSessionErrorBanner()?.props.error as Error)?.message).toBe(
        'Delayed create fail 1',
      );

      (appA5Third.findNewSessionInlineInput()!.props.onChange as (next: string) => void)('');
      await appA5Third.drain();
      appA5Third.removeNewSessionAttachment(0);
      await flushMicrotasks(12);
      await appA5Third.drain();
      expect(appA5Third.findNewSessionInlineInput()!.props.value).toBe('双失败原稿2');
      expect(appA5Third.getNewSessionAttachmentPaths()).toEqual(['/ws/dual-2.txt']);
      expect((appA5Third.findNewSessionErrorBanner()?.props.error as Error)?.message).toBe(
        'Delayed create fail 2',
      );
      appA5Third.unmount();

      // Scenario A6a：createSession 等待期间用户已在新建页继续编写第二份草稿并添加第二个附件 → createSession 失败时不回写第一份覆盖第二份、也不产生正文1+附件2错配；清空第二份正文并移除第二个附件后完整恢复第一份原稿、第一个附件与已关闭状态
      const modsA6a = await loadFreshAppModules();
      const deferredCreateA6a = createDeferred<Session>();
      const appA6a = mountHeadlessApp(modsA6a, {
        createSession: async () => deferredCreateA6a.promise,
      });
      await appA6a.drain();
      await appA6a.getNewSessionHandle()!.addAttachmentPaths(['/ws/first-fail.txt']);
      await appA6a.drain();
      (appA6a.findNewSessionInlineInput()!.props.onChange as (next: string) => void)(
        '等待创建首份原稿',
      );
      await appA6a.drain();
      (appA6a.findNewSessionSendButton()!.props.onClick as () => void)();
      await flushMicrotasks(12);
      await appA6a.drain();

      await appA6a.getNewSessionHandle()!.addAttachmentPaths(['/ws/second-live.txt']);
      await appA6a.drain();
      (appA6a.findNewSessionInlineInput()!.props.onChange as (next: string) => void)(
        '等待创建期间第二份草稿',
      );
      await appA6a.drain();

      deferredCreateA6a.reject(new Error('Simulated create fail while editing second draft'));
      await flushMicrotasks(16);
      await appA6a.drain();
      expect(appA6a.findNewSessionInlineInput()!.props.value).toBe('等待创建期间第二份草稿');
      expect(appA6a.getNewSessionAttachmentPaths()).toEqual(['/ws/second-live.txt']);
      const bannerA6a = appA6a.findNewSessionErrorBanner();
      expect((bannerA6a?.props.error as Error)?.message).toBe(
        'Simulated create fail while editing second draft',
      );
      (bannerA6a!.props.onDismiss as () => void)();
      await appA6a.drain();
      expect(appA6a.findNewSessionErrorBanner()).toBeNull();

      (appA6a.findNewSessionInlineInput()!.props.onChange as (next: string) => void)('');
      await appA6a.drain();
      expect(appA6a.findNewSessionInlineInput()!.props.value).toBe('');
      expect(appA6a.getNewSessionAttachmentPaths()).toEqual(['/ws/second-live.txt']);

      appA6a.removeNewSessionAttachment(0);
      await flushMicrotasks(12);
      await appA6a.drain();
      expect(appA6a.findNewSessionInlineInput()!.props.value).toBe('等待创建首份原稿');
      expect(appA6a.getNewSessionAttachmentPaths()).toEqual(['/ws/first-fail.txt']);
      expect(appA6a.findNewSessionErrorBanner()).toBeNull();
      appA6a.unmount();

      // Scenario A6b：createSession 等待期间继续编写第二份草稿并添加第二个附件 → createSession 成功接管后，切回新建会话页仍完整保留第二份正文与第二个附件
      const modsA6b = await loadFreshAppModules();
      const deferredCreateA6b = createDeferred<Session>();
      const sessA6b = makeSession('sess_a6b_succeed', 'a6b-succeed');
      const sendSpyA6b = vi.fn().mockResolvedValue({});
      const appA6b = mountHeadlessApp(modsA6b, {
        createSession: async () => deferredCreateA6b.promise,
        getSession: async () => makeEmptyDetail(sessA6b),
        send: sendSpyA6b,
      });
      await appA6b.drain();
      await appA6b.getNewSessionHandle()!.addAttachmentPaths(['/ws/first-ok.txt']);
      await appA6b.drain();
      (appA6b.findNewSessionInlineInput()!.props.onChange as (next: string) => void)(
        '等待创建成功首份',
      );
      await appA6b.drain();
      (appA6b.findNewSessionSendButton()!.props.onClick as () => void)();
      await flushMicrotasks(12);
      await appA6b.drain();

      await appA6b.getNewSessionHandle()!.addAttachmentPaths(['/ws/second-survive.txt']);
      await appA6b.drain();
      (appA6b.findNewSessionInlineInput()!.props.onChange as (next: string) => void)(
        '等待创建成功期间第二份草稿',
      );
      await appA6b.drain();

      deferredCreateA6b.resolve(sessA6b);
      await flushMicrotasks(16);
      await appA6b.drain();
      expect(appA6b.findActiveComposer()).not.toBeNull();
      expect(sendSpyA6b).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: sessA6b.id,
          text: '等待创建成功首份',
          attachments: [expect.objectContaining({ path: '/ws/first-ok.txt' })],
        }),
      );

      appA6b.triggerNewSessionFromSidebar();
      await appA6b.drain();
      expect(appA6b.findNewSessionInlineInput()!.props.value).toBe('等待创建成功期间第二份草稿');
      expect(appA6b.getNewSessionAttachmentPaths()).toEqual(['/ws/second-survive.txt']);
      appA6b.unmount();

      // Scenario A7：两次未受理失败正文完全相同（#1 仅正文、#2 同正文带附件）→ 重挂恢复 #1 时绝不误消 #2 或串入 #2 附件与报错；清空 #1 后再按序恢复 #2
      const modsA7 = await loadFreshAppModules();
      const deferredCreateA7First = createDeferred<Session>();
      const deferredCreateA7Second = createDeferred<Session>();
      let createCallsA7 = 0;
      const appA7First = mountHeadlessApp(modsA7, {
        createSession: async () => {
          createCallsA7 += 1;
          return createCallsA7 === 1 ? deferredCreateA7First.promise : deferredCreateA7Second.promise;
        },
      });
      await appA7First.drain();
      (appA7First.findNewSessionInlineInput()!.props.onChange as (next: string) => void)(
        '相同正文双失败',
      );
      await appA7First.drain();
      (appA7First.findNewSessionSendButton()!.props.onClick as () => void)();
      await flushMicrotasks(12);
      appA7First.unmount();

      const appA7Second = mountHeadlessApp(modsA7, {
        createSession: async () => {
          createCallsA7 += 1;
          return createCallsA7 === 1 ? deferredCreateA7First.promise : deferredCreateA7Second.promise;
        },
      });
      await appA7Second.drain();
      await appA7Second.getNewSessionHandle()!.addAttachmentPaths(['/ws/same-text-2.txt']);
      await appA7Second.drain();
      (appA7Second.findNewSessionInlineInput()!.props.onChange as (next: string) => void)(
        '相同正文双失败',
      );
      await appA7Second.drain();
      (appA7Second.findNewSessionSendButton()!.props.onClick as () => void)();
      await flushMicrotasks(12);
      appA7Second.unmount();

      deferredCreateA7First.reject(new Error('Same-text fail 1'));
      deferredCreateA7Second.reject(new Error('Same-text fail 2'));
      await flushMicrotasks(16);

      const appA7Third = mountHeadlessApp(modsA7, {});
      await appA7Third.drain();
      expect(appA7Third.findNewSessionInlineInput()!.props.value).toBe('相同正文双失败');
      expect(appA7Third.getNewSessionAttachmentPaths()).toEqual([]);
      expect((appA7Third.findNewSessionErrorBanner()?.props.error as Error)?.message).toBe(
        'Same-text fail 1',
      );

      (appA7Third.findNewSessionInlineInput()!.props.onChange as (next: string) => void)('');
      await flushMicrotasks(12);
      await appA7Third.drain();
      expect(appA7Third.findNewSessionInlineInput()!.props.value).toBe('相同正文双失败');
      expect(appA7Third.getNewSessionAttachmentPaths()).toEqual(['/ws/same-text-2.txt']);
      expect((appA7Third.findNewSessionErrorBanner()?.props.error as Error)?.message).toBe(
        'Same-text fail 2',
      );
      appA7Third.unmount();

      // Scenario A8：新建页恢复附件期间 inspectAttachment 尚未完成再次发生根重挂 → 未完成确认前绝不丢弃队列，第三次挂载后仍完整恢复正文、全部两件附件与报错
      const modsA8 = await loadFreshAppModules();
      const deferredCreateA8 = createDeferred<Session>();
      const deferredInspectA8 = createDeferred<{
        state: 'ok';
        attachment: {
          id: string;
          kind: 'text';
          path: string;
          name: string;
          sha256: string;
          sizeBytes: number;
          mimeType: null;
          createdAt: string;
        };
        message: null;
      }>();
      let inspectA8Started = false;
      const appA8First = mountHeadlessApp(modsA8, {
        createSession: async () => deferredCreateA8.promise,
      });
      await appA8First.drain();
      await appA8First
        .getNewSessionHandle()!
        .addAttachmentPaths(['/ws/mid-remount-1.txt', '/ws/mid-remount-2.txt']);
      await appA8First.drain();
      (appA8First.findNewSessionInlineInput()!.props.onChange as (next: string) => void)(
        '校验中重挂原稿',
      );
      await appA8First.drain();
      (appA8First.findNewSessionSendButton()!.props.onClick as () => void)();
      await flushMicrotasks(12);
      appA8First.unmount();

      deferredCreateA8.reject(new Error('Mid-inspect remount fail'));
      await flushMicrotasks(16);

      const appA8Second = mountHeadlessApp(modsA8, {
        inspectAttachment: async (input: { path: string }) => {
          if (input.path === '/ws/mid-remount-1.txt') {
            inspectA8Started = true;
            return deferredInspectA8.promise;
          }
          const name = input.path.replace(/\\/g, '/').split('/').at(-1) ?? 'file.txt';
          return {
            state: 'ok' as const,
            attachment: {
              id: `att_${name}`,
              kind: 'text' as const,
              path: input.path,
              name,
              sha256: `sha_${name}`,
              sizeBytes: 12,
              mimeType: null,
              createdAt: '2026-11-28T00:00:00.000Z',
            },
            message: null,
          };
        },
      });
      await appA8Second.drain();
      expect(inspectA8Started).toBe(true);
      expect(appA8Second.findNewSessionInlineInput()!.props.value).toBe('校验中重挂原稿');
      appA8Second.unmount();

      const appA8Third = mountHeadlessApp(modsA8, {});
      await appA8Third.drain();
      expect(appA8Third.findNewSessionInlineInput()!.props.value).toBe('校验中重挂原稿');
      expect(appA8Third.getNewSessionAttachmentPaths()).toEqual([
        '/ws/mid-remount-1.txt',
        '/ws/mid-remount-2.txt',
      ]);
      expect((appA8Third.findNewSessionErrorBanner()?.props.error as Error)?.message).toBe(
        'Mid-inspect remount fail',
      );
      deferredInspectA8.resolve({
        state: 'ok',
        attachment: {
          id: 'att_mid-remount-1.txt',
          kind: 'text',
          path: '/ws/mid-remount-1.txt',
          name: 'mid-remount-1.txt',
          sha256: 'sha_mid-remount-1.txt',
          sizeBytes: 12,
          mimeType: null,
          createdAt: '2026-11-28T00:00:00.000Z',
        },
        message: null,
      });
      await flushMicrotasks(12);
      await appA8Third.drain();
      (appA8Third.findNewSessionInlineInput()!.props.onChange as (next: string) => void)('');
      await appA8Third.drain();
      appA8Third.removeNewSessionAttachment(1);
      appA8Third.removeNewSessionAttachment(0);
      await flushMicrotasks(12);
      await appA8Third.drain();
      expect(appA8Third.findNewSessionInlineInput()!.props.value).toBe('');
      expect(appA8Third.getNewSessionAttachmentPaths()).toEqual([]);
      appA8Third.unmount();

      // Scenario A8b：会话接管后首发失败恢复附件期间再次发生根重挂 → 未完成确认前不丢弃恢复记录，再次回到该会话仍完整恢复两件附件与报错
      const modsA8b = await loadFreshAppModules();
      const sessA8b = makeSession('sess_a8b_mid_inspect', 'a8b-mid-inspect');
      const deferredEnsureA8b = createDeferred<void>();
      const deferredActInspectA8b = createDeferred<{
        state: 'ok';
        attachment: {
          id: string;
          kind: 'text';
          path: string;
          name: string;
          sha256: string;
          sizeBytes: number;
          mimeType: null;
          createdAt: string;
        };
        message: null;
      }>();
      let actInspectStarted = false;
      const appA8bFirst = mountHeadlessApp(modsA8b, {
        createSession: async () => sessA8b,
        getSession: async () => makeEmptyDetail(sessA8b),
        ensureSessionEvents: async () => deferredEnsureA8b.promise,
      });
      await appA8bFirst.drain();
      await appA8bFirst
        .getNewSessionHandle()!
        .addAttachmentPaths(['/ws/act-mid-1.txt', '/ws/act-mid-2.txt']);
      await appA8bFirst.drain();
      (appA8bFirst.findNewSessionInlineInput()!.props.onChange as (next: string) => void)(
        '会话接管后校验中重挂',
      );
      await appA8bFirst.drain();
      (appA8bFirst.findNewSessionSendButton()!.props.onClick as () => void)();
      await flushMicrotasks(16);
      await appA8bFirst.drain();
      expect(appA8bFirst.findActiveComposer()).not.toBeNull();
      appA8bFirst.unmount();

      deferredEnsureA8b.reject(new Error('Active mid-inspect fail'));
      await flushMicrotasks(16);

      const appA8bSecond = mountHeadlessApp(modsA8b, {
        listSessions: async () => [sessA8b],
        getSession: async (sid: string) => (sid === sessA8b.id ? makeEmptyDetail(sessA8b) : null),
        inspectAttachment: async (input: { path: string }) => {
          if (input.path === '/ws/act-mid-1.txt') {
            actInspectStarted = true;
            return deferredActInspectA8b.promise;
          }
          const name = input.path.replace(/\\/g, '/').split('/').at(-1) ?? 'file.txt';
          return {
            state: 'ok' as const,
            attachment: {
              id: `att_${name}`,
              kind: 'text' as const,
              path: input.path,
              name,
              sha256: `sha_${name}`,
              sizeBytes: 12,
              mimeType: null,
              createdAt: '2026-11-28T00:00:00.000Z',
            },
            message: null,
          };
        },
      });
      await appA8bSecond.drain();
      expect(actInspectStarted).toBe(true);
      expect(appA8bSecond.findActiveInlineInput()!.props.value).toBe('会话接管后校验中重挂');
      appA8bSecond.unmount();

      const appA8bThird = mountHeadlessApp(modsA8b, {
        listSessions: async () => [sessA8b],
        getSession: async (sid: string) => (sid === sessA8b.id ? makeEmptyDetail(sessA8b) : null),
      });
      await appA8bThird.drain();
      expect(appA8bThird.findActiveInlineInput()!.props.value).toBe('会话接管后校验中重挂');
      expect(appA8bThird.getActiveAttachmentPaths()).toEqual([
        '/ws/act-mid-1.txt',
        '/ws/act-mid-2.txt',
      ]);
      expect((appA8bThird.findActiveErrorBanner()?.props.error as Error)?.message).toBe(
        'Active mid-inspect fail',
      );
      deferredActInspectA8b.resolve({
        state: 'ok',
        attachment: {
          id: 'att_act-mid-1.txt',
          kind: 'text',
          path: '/ws/act-mid-1.txt',
          name: 'act-mid-1.txt',
          sha256: 'sha_act-mid-1.txt',
          sizeBytes: 12,
          mimeType: null,
          createdAt: '2026-11-28T00:00:00.000Z',
        },
        message: null,
      });
      await flushMicrotasks(12);
      appA8bThird.unmount();

      // Scenario B：createSession 接管后，经真实 <Composer> 发送并首次 ensureSessionEvents 拒绝 → 不发 send 并在真实接管后的会话 <Composer> 恢复正文、附件与报错；紧接着再点真实发送按钮成功发出并清稿
      const modsB = await loadFreshAppModules();
      const sessB = makeSession('sess_sub_fail', 'sub-fail');
      const sendSpyB = vi.fn().mockResolvedValue({});
      let ensureCallsB = 0;
      const appB = mountHeadlessApp(modsB, {
        createSession: async () => sessB,
        getSession: async () => makeEmptyDetail(sessB),
        ensureSessionEvents: async () => {
          ensureCallsB += 1;
          if (ensureCallsB === 1) {
            throw new Error('Simulated ensureSessionEvents failure');
          }
        },
        send: sendSpyB,
      });
      await appB.drain();
      await appB.getNewSessionHandle()!.addAttachmentPaths(['/ws/sub-fail.txt']);
      await appB.drain();
      (appB.findNewSessionInlineInput()!.props.onChange as (next: string) => void)('订阅失败正文');
      await appB.drain();
      (appB.findNewSessionSendButton()!.props.onClick as () => void)();
      await flushMicrotasks(16);
      await appB.drain();
      expect(ensureCallsB).toBe(1);
      expect(sendSpyB).not.toHaveBeenCalled();
      expect(appB.findActiveComposer()).not.toBeNull();
      expect(appB.findActiveInlineInput()!.props.value).toBe('订阅失败正文');
      expect(appB.getActiveAttachmentPaths()).toEqual(['/ws/sub-fail.txt']);
      expect((appB.findActiveErrorBanner()?.props.error as Error)?.message).toBe(
        'Simulated ensureSessionEvents failure',
      );

      const retrySendBtnB = appB.findActiveSendButton();
      expect(retrySendBtnB).not.toBeNull();
      expect(retrySendBtnB!.props.disabled).toBe(false);
      (retrySendBtnB!.props.onClick as () => void)();
      await flushMicrotasks(16);
      await appB.drain();
      expect(ensureCallsB).toBe(2);
      expect(sendSpyB).toHaveBeenCalledTimes(1);
      expect(sendSpyB).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: sessB.id,
          text: '订阅失败正文',
          attachments: [
            expect.objectContaining({ path: '/ws/sub-fail.txt' }),
          ],
        }),
      );
      expect(appB.findActiveInlineInput()!.props.value).toBe('');
      expect(appB.getActiveAttachmentPaths()).toEqual([]);
      appB.unmount();

      // Scenario C1：经真实 <Composer> 提交，同会话另一轮消息抢先 turn.started 与落库时，首发请求失败仍在真实会话 <Composer> 恢复正文、附件与报错
      const modsC1 = await loadFreshAppModules();
      const sessC = makeSession('sess_race_real', 'race-real');
      const deferredSendC = createDeferred<unknown>();
      let capturedSendReqId: string | undefined;
      let capturedListenerC: ((event: RunEvent) => void) | null = null;
      const otherTurn = {
        id: 'turn_other',
        sessionId: sessC.id,
        seq: 1,
        status: 'completed' as const,
        providerId: 'prov1',
        modelId: 'model1',
        startedAt: '2026-11-28T00:00:00.000Z',
        endedAt: '2026-11-28T00:00:01.000Z',
        error: null,
      };
      const otherStartEvent: RunEvent = {
        id: 'ev_other',
        sessionId: sessC.id,
        turnId: 'turn_other',
        seq: 1,
        callId: null,
        owner: { kind: 'main', id: 'c1', label: null },
        type: 'turn.started',
        payload: { turn: otherTurn, requestId: 'req_other_B' },
        createdAt: '2026-11-28T00:00:00.000Z',
      };
      const raceDetailWithOtherTurn: SessionDetail = {
        ...makeEmptyDetail(sessC),
        turns: [otherTurn],
        events: [otherStartEvent],
      };
      const appC = mountHeadlessApp(modsC1, {
        createSession: async () => sessC,
        getSession: async () => raceDetailWithOtherTurn,
        subscribe: (_sid: string, listener: (event: RunEvent) => void) => {
          capturedListenerC = listener;
          return () => {
            if (capturedListenerC === listener) capturedListenerC = null;
          };
        },
        send: async (input: { requestId?: string }) => {
          capturedSendReqId = input.requestId;
          return deferredSendC.promise;
        },
      });
      await appC.drain();
      await appC.getNewSessionHandle()!.addAttachmentPaths(['/ws/race-a.txt']);
      await appC.drain();
      (appC.findNewSessionInlineInput()!.props.onChange as (next: string) => void)('并发首发A');
      await appC.drain();
      (appC.findNewSessionSendButton()!.props.onClick as () => void)();
      await flushMicrotasks(16);
      await appC.drain();
      expect(typeof capturedSendReqId).toBe('string');
      expect(capturedSendReqId!.length).toBeGreaterThan(0);
      expect(capturedListenerC).not.toBeNull();

      capturedListenerC!(otherStartEvent);
      await appC.drain();

      deferredSendC.reject(new Error('Simulated initial send failure after other turn'));
      await flushMicrotasks(16);
      await appC.drain();

      expect(appC.findActiveComposer()).not.toBeNull();
      expect(appC.findActiveInlineInput()!.props.value).toBe('并发首发A');
      expect(appC.getActiveAttachmentPaths()).toEqual(['/ws/race-a.txt']);
      expect((appC.findActiveErrorBanner()?.props.error as Error)?.message).toBe(
        'Simulated initial send failure after other turn',
      );
      appC.unmount();

      // Scenario C2：单独派活经真实 <Composer> 首发期间即使同会话另一轮抢先 turn.started（含无 requestId）与落库，也不得提前清稿，失败时在真实会话 <Composer> 完整恢复正文与报错
      const modsC2 = await loadFreshAppModules();
      const sessSub = makeSession('sess_subagent_race', 'subagent-race');
      const deferredSubagentRun = createDeferred<{ ok: boolean; childSessionId: string; output: string }>();
      let capturedListenerSub: ((event: RunEvent) => void) | null = null;
      const otherTurnSub = { ...otherTurn, sessionId: sessSub.id };
      const otherEventWithoutReqId: RunEvent = {
        ...otherStartEvent,
        id: 'ev_other_noreq',
        sessionId: sessSub.id,
        payload: { turn: otherTurnSub },
      };
      const otherEventWithOtherReqId: RunEvent = {
        ...otherStartEvent,
        id: 'ev_other_req',
        sessionId: sessSub.id,
        payload: { turn: otherTurnSub, requestId: 'req_other_sub' },
      };
      const detailOtherSub: SessionDetail = {
        ...makeEmptyDetail(sessSub),
        turns: [otherTurnSub],
        events: [otherEventWithoutReqId],
      };
      const appSub = mountHeadlessApp(modsC2, {
        createSession: async () => sessSub,
        getSession: async () => detailOtherSub,
        subscribe: (_sid: string, listener: (event: RunEvent) => void) => {
          capturedListenerSub = listener;
          return () => {
            if (capturedListenerSub === listener) capturedListenerSub = null;
          };
        },
        collaborationRun: async () => deferredSubagentRun.promise,
      });
      await appSub.drain();
      const newComposerSub = appSub.findNewSessionComposer();
      expect(newComposerSub).not.toBeNull();
      const collabOpts = newComposerSub!.props.collaboration as {
        onSelect: (sel: CollaborationSelection | null) => void;
      };
      collabOpts.onSelect({ kind: 'subagent', profileId: 'prof_1' });
      await appSub.drain();
      (appSub.findNewSessionInlineInput()!.props.onChange as (next: string) => void)('单独派活未受理草稿');
      await appSub.drain();
      (appSub.findNewSessionSendButton()!.props.onClick as () => void)();
      await flushMicrotasks(16);
      await appSub.drain();
      expect(capturedListenerSub).not.toBeNull();

      capturedListenerSub!(otherEventWithoutReqId);
      capturedListenerSub!(otherEventWithOtherReqId);
      await appSub.drain();
      expect(appSub.findActiveInlineInput()!.props.value).toBe('单独派活未受理草稿');

      deferredSubagentRun.reject(new Error('Simulated subagent launch failure'));
      await flushMicrotasks(16);
      await appSub.drain();
      expect(appSub.findActiveInlineInput()!.props.value).toBe('单独派活未受理草稿');
      expect((appSub.findActiveErrorBanner()?.props.error as Error)?.message).toBe(
        'Simulated subagent launch failure',
      );
      appSub.unmount();
    });
  });
});

it('换模保存回执前保留草稿，过时发送不得使用旧模型', async () => {
  await runHeadlessAppScenario(async ({ loadFreshAppModules, makeSession, makeEmptyDetail, createDeferred, mountHeadlessApp }) => {
    const session = { ...makeSession('model-change'), routeGroupId: 'route-old' };
    const selected = { ...session, routeGroupId: null, providerId: 'prov1', modelId: 'model1' };
    const pending = createDeferred<Session>();
    const setSessionModel = vi.fn(() => pending.promise);
    const send = vi.fn(async () => { throw new Error('发送测试回执'); });
    const app = mountHeadlessApp(await loadFreshAppModules(), {
      listSessions: async () => [session], getSession: async () => makeEmptyDetail(session), setSessionModel, send,
    });
    await app.drain();
    app.triggerSelectSessionFromSidebar(session.id);
    await app.drain();
    const props = app.getActiveComposerProps()!;
    const select = props.onSelectModel as (providerId: string, modelId: string) => Promise<void>;
    const submit = props.onSend as (text: string) => Promise<void>;
    const save = select('prov1', 'model1');
    expect(setSessionModel).toHaveBeenCalledExactlyOnceWith({
      sessionId: session.id, providerId: 'prov1', modelId: 'model1', routeGroupId: null, disableOrchestration: true,
    });
    await expect(submit('草稿')).rejects.toThrow('模型选择正在更新');
    expect(send).not.toHaveBeenCalled();
    pending.resolve(selected);
    await save;
    await expect(submit('草稿')).rejects.toThrow('模型选择正在更新');
    await app.drain();
    const freshSubmit = app.getActiveComposerProps()!.onSend as typeof submit;
    await freshSubmit('草稿').catch(() => {});
    expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ providerId: 'prov1', modelId: 'model1', text: '草稿' }));
  });
});
