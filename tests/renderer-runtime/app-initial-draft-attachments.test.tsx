import type * as ReactModule from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { Session } from '../../src/shared/contracts';
import { runHeadlessAppScenario } from './_helpers/headless-app-harness';

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof ReactModule>('react');
  const { createMockedReactModule } = await import('./_helpers/headless-react-harness');
  return createMockedReactModule(actual);
});

describe('App 首发草稿附件保留与跨会话隔离', () => {
  it('createSession 成功接管时同步保留第二份草稿批量待校验的全部附件路径', async () => {
    await runHeadlessAppScenario(
      async ({
        loadFreshAppModules,
        createDeferred,
        makeSession,
        makeEmptyDetail,
        flushMicrotasks,
        mountHeadlessApp,
      }) => {
        const mods = await loadFreshAppModules();
        const deferredCreate = createDeferred<Session>();
        const deferredInspect1 = createDeferred<{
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
        const sess = makeSession('sess_batch_draft2', 'batch-draft2');
        const app = mountHeadlessApp(mods, {
          createSession: async () => deferredCreate.promise,
          getSession: async () => makeEmptyDetail(sess),
          send: async () => ({}),
          inspectAttachment: async (input: { path: string }) => {
            if (input.path === '/ws/second-batch-1.txt') {
              return deferredInspect1.promise;
            }
            const fileName = input.path.replace(/\\/g, '/').split('/').at(-1) ?? 'file.txt';
            return {
              state: 'ok' as const,
              attachment: {
                id: `att_${fileName}`,
                kind: 'text' as const,
                path: input.path,
                name: fileName,
                sha256: `sha_${fileName}`,
                sizeBytes: 12,
                mimeType: null,
                createdAt: '2026-11-28T00:00:00.000Z',
              },
              message: null,
            };
          },
        });
        await app.drain();
        await app.getNewSessionHandle()!.addAttachmentPaths(['/ws/first-batch.txt']);
        await app.drain();
        (app.findNewSessionInlineInput()!.props.onChange as (next: string) => void)('第一份批量原稿');
        await app.drain();
        (app.findNewSessionSendButton()!.props.onClick as () => void)();
        await flushMicrotasks(12);
        await app.drain();

        // 发起第二份批量加附件且不 await（第一个文件卡在校验中），紧接着 createSession 接管切走
        void app
          .getNewSessionHandle()!
          .addAttachmentPaths(['/ws/second-batch-1.txt', '/ws/second-batch-2.txt']);
        (app.findNewSessionInlineInput()!.props.onChange as (next: string) => void)(
          '第二份多附件草稿',
        );
        await app.drain();

        deferredCreate.resolve(sess);
        await flushMicrotasks(16);
        await app.drain();
        expect(app.findActiveComposer()).not.toBeNull();

        deferredInspect1.resolve({
          state: 'ok',
          attachment: {
            id: 'att_second-batch-1.txt',
            kind: 'text',
            path: '/ws/second-batch-1.txt',
            name: 'second-batch-1.txt',
            sha256: 'sha_second-batch-1.txt',
            sizeBytes: 12,
            mimeType: null,
            createdAt: '2026-11-28T00:00:00.000Z',
          },
          message: null,
        });
        await flushMicrotasks(12);
        await app.drain();

        app.triggerNewSessionFromSidebar();
        await app.drain();
        expect(app.findNewSessionInlineInput()!.props.value).toBe('第二份多附件草稿');
        expect(app.getNewSessionAttachmentPaths()).toEqual([
          '/ws/second-batch-1.txt',
          '/ws/second-batch-2.txt',
        ]);
        app.unmount();
      },
    );
  });

  it('createSession 等待期间根界面重挂保留第二份草稿已校验附件且拒绝后按归属隔离恢复', async () => {
    await runHeadlessAppScenario(
      async ({
        loadFreshAppModules,
        createDeferred,
        flushMicrotasks,
        mountHeadlessApp,
      }) => {
        const mods = await loadFreshAppModules();
        const deferredCreate = createDeferred<Session>();
        const app1 = mountHeadlessApp(mods, {
          createSession: async () => deferredCreate.promise,
        });
        await app1.drain();
        await app1.getNewSessionHandle()!.addAttachmentPaths(['/ws/first-pending-remount.txt']);
        await app1.drain();
        (app1.findNewSessionInlineInput()!.props.onChange as (next: string) => void)(
          '首份等待重挂草稿',
        );
        await app1.drain();
        (app1.findNewSessionSendButton()!.props.onClick as () => void)();
        await flushMicrotasks(12);
        await app1.drain();

        await app1
          .getNewSessionHandle()!
          .addAttachmentPaths(['/ws/second-validated-1.txt', '/ws/second-validated-2.txt']);
        await app1.drain();
        (app1.findNewSessionInlineInput()!.props.onChange as (next: string) => void)(
          '重挂保活第二份草稿',
        );
        await app1.drain();
        app1.unmount();

        const app2 = mountHeadlessApp(mods, {
          createSession: async () => deferredCreate.promise,
        });
        await app2.drain();
        expect(app2.findNewSessionInlineInput()!.props.value).toBe('重挂保活第二份草稿');
        expect(app2.getNewSessionAttachmentPaths()).toEqual([
          '/ws/second-validated-1.txt',
          '/ws/second-validated-2.txt',
        ]);
        expect(app2.findNewSessionErrorBanner()).toBeNull();

        deferredCreate.reject(new Error('Draft 1 fail after remount with validated Draft 2'));
        await flushMicrotasks(16);
        await app2.drain();
        expect(app2.findNewSessionInlineInput()!.props.value).toBe('重挂保活第二份草稿');
        expect(app2.getNewSessionAttachmentPaths()).toEqual([
          '/ws/second-validated-1.txt',
          '/ws/second-validated-2.txt',
        ]);
        const banner = app2.findNewSessionErrorBanner();
        expect((banner?.props.error as Error)?.message).toBe(
          'Draft 1 fail after remount with validated Draft 2',
        );
        (banner!.props.onDismiss as () => void)();
        await app2.drain();
        expect(app2.findNewSessionErrorBanner()).toBeNull();

        (app2.findNewSessionInlineInput()!.props.onChange as (next: string) => void)('');
        app2.removeNewSessionAttachment(1);
        app2.removeNewSessionAttachment(0);
        await flushMicrotasks(12);
        await app2.drain();
        expect(app2.findNewSessionInlineInput()!.props.value).toBe('首份等待重挂草稿');
        expect(app2.getNewSessionAttachmentPaths()).toEqual(['/ws/first-pending-remount.txt']);
        expect(app2.findNewSessionErrorBanner()).toBeNull();
        app2.unmount();
      },
    );
  });

  it('会话已创建但首发未受理时用户已改写正文与新增附件不混入旧附件并在清空后成对恢复', async () => {
    await runHeadlessAppScenario(
      async ({
        loadFreshAppModules,
        createDeferred,
        makeSession,
        makeEmptyDetail,
        flushMicrotasks,
        mountHeadlessApp,
      }) => {
        const mods = await loadFreshAppModules();
        const sess = makeSession('sess_ensure_edit_own', 'ensure-edit-own');
        const deferredEnsure = createDeferred<void>();
        const app = mountHeadlessApp(mods, {
          createSession: async () => sess,
          getSession: async () => makeEmptyDetail(sess),
          ensureSessionEvents: async () => deferredEnsure.promise,
        });
        await app.drain();
        await app
          .getNewSessionHandle()!
          .addAttachmentPaths(['/ws/init-old-1.txt', '/ws/init-old-2.txt']);
        await app.drain();
        (app.findNewSessionInlineInput()!.props.onChange as (next: string) => void)(
          '已建会话首发原稿',
        );
        await app.drain();
        (app.findNewSessionSendButton()!.props.onClick as () => void)();
        await flushMicrotasks(16);
        await app.drain();
        expect(app.findActiveComposer()).not.toBeNull();

        (app.findActiveInlineInput()!.props.onChange as (next: string) => void)(
          '用户改写的新消息',
        );
        await app.getActiveComposerHandle()!.addAttachmentPaths(['/ws/user-new-att.txt']);
        await app.drain();

        deferredEnsure.reject(new Error('Initial ensure failed after user edited new draft'));
        await flushMicrotasks(16);
        await app.drain();
        expect(app.findActiveInlineInput()!.props.value).toBe('用户改写的新消息');
        expect(app.getActiveAttachmentPaths()).toEqual(['/ws/user-new-att.txt']);
        const banner = app.findActiveErrorBanner();
        expect((banner?.props.error as Error)?.message).toBe(
          'Initial ensure failed after user edited new draft',
        );
        (banner!.props.onDismiss as () => void)();
        await app.drain();
        expect(app.findActiveErrorBanner()).toBeNull();

        (app.findActiveInlineInput()!.props.onChange as (next: string) => void)('');
        app.removeActiveAttachment(0);
        await flushMicrotasks(12);
        await app.drain();
        expect(app.findActiveInlineInput()!.props.value).toBe('已建会话首发原稿');
        expect(app.getActiveAttachmentPaths()).toEqual([
          '/ws/init-old-1.txt',
          '/ws/init-old-2.txt',
        ]);
        expect(app.findActiveErrorBanner()).toBeNull();
        app.unmount();
      },
    );
  });

  it('仅附件首发失败关闭错误条后在校验中重挂不重弹同一错误条', async () => {
    await runHeadlessAppScenario(
      async ({
        loadFreshAppModules,
        createDeferred,
        flushMicrotasks,
        mountHeadlessApp,
      }) => {
        const mods = await loadFreshAppModules();
        const deferredCreate = createDeferred<Session>();
        const deferredInspect = createDeferred<{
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
        const app1 = mountHeadlessApp(mods, {
          createSession: async () => deferredCreate.promise,
        });
        await app1.drain();
        await app1.getNewSessionHandle()!.addAttachmentPaths(['/ws/att-only-dismiss.txt']);
        await app1.drain();
        expect(app1.findNewSessionInlineInput()!.props.value).toBe('');
        (app1.findNewSessionSendButton()!.props.onClick as () => void)();
        await flushMicrotasks(12);
        app1.unmount();

        deferredCreate.reject(new Error('Attachment-only create failed'));
        await flushMicrotasks(16);

        const app2 = mountHeadlessApp(mods, {
          inspectAttachment: async () => deferredInspect.promise,
        });
        await app2.drain();
        const banner2 = app2.findNewSessionErrorBanner();
        expect((banner2?.props.error as Error)?.message).toBe('Attachment-only create failed');
        (banner2!.props.onDismiss as () => void)();
        await app2.drain();
        expect(app2.findNewSessionErrorBanner()).toBeNull();
        app2.unmount();

        const app3 = mountHeadlessApp(mods, {});
        await app3.drain();
        expect(app3.findNewSessionInlineInput()!.props.value).toBe('');
        expect(app3.getNewSessionAttachmentPaths()).toEqual(['/ws/att-only-dismiss.txt']);
        expect(app3.findNewSessionErrorBanner()).toBeNull();
        app3.unmount();
      },
    );
  });

  it('校验中删除附件后在重挂与切换会话往返时三条恢复路径均只恢复剩余附件且全删不复活', async () => {
    await runHeadlessAppScenario(
      async ({
        loadFreshAppModules,
        createDeferred,
        makeSession,
        makeEmptyDetail,
        flushMicrotasks,
        mountHeadlessApp,
      }) => {
        const defaultInspect = (input: { path: string }) => {
          const fileName = input.path.replace(/\\/g, '/').split('/').at(-1) ?? 'file.txt';
          return Promise.resolve({
            state: 'ok' as const,
            attachment: {
              id: `att_${fileName}`,
              kind: 'text' as const,
              path: input.path,
              name: fileName,
              sha256: `sha_${fileName}`,
              sizeBytes: 12,
              mimeType: null,
              createdAt: '2026-11-28T00:00:00.000Z',
            },
            message: null,
          });
        };

        // 路径 1：新建页第二份草稿附件在校验中删除 A、切会话往返，及全删 B 后重挂
        const mods1 = await loadFreshAppModules();
        const sessCreated1 = makeSession('sess_p1_created', 'p1-created');
        const sessOther1 = makeSession('sess_p1_other', 'p1-other');
        const deferredCreate1 = createDeferred<Session>();
        const deferredInspectA1 = createDeferred<unknown>();
        const deferredInspectB1 = createDeferred<unknown>();
        let hangPath1: string | null = null;
        const app1 = mountHeadlessApp(mods1, {
          listSessions: async () => [sessCreated1, sessOther1],
          getSession: async (sid: string) =>
            makeEmptyDetail(sid === sessOther1.id ? sessOther1 : sessCreated1),
          createSession: async () => deferredCreate1.promise,
          inspectAttachment: async (input: { path: string }) => {
            if (hangPath1 && input.path === hangPath1) {
              return input.path === '/ws/second-del-a.txt'
                ? deferredInspectA1.promise
                : deferredInspectB1.promise;
            }
            return defaultInspect(input);
          },
        });
        await app1.drain();
        await app1.getNewSessionHandle()!.addAttachmentPaths(['/ws/first-del.txt']);
        await app1.drain();
        (app1.findNewSessionInlineInput()!.props.onChange as (next: string) => void)('第一份待发');
        await app1.drain();
        (app1.findNewSessionSendButton()!.props.onClick as () => void)();
        await flushMicrotasks(12);
        await app1.drain();

        await app1
          .getNewSessionHandle()!
          .addAttachmentPaths(['/ws/second-del-a.txt', '/ws/second-del-b.txt']);
        await app1.drain();
        (app1.findNewSessionInlineInput()!.props.onChange as (next: string) => void)('第二份保留B');
        await app1.drain();

        deferredCreate1.resolve(sessCreated1);
        await flushMicrotasks(16);
        await app1.drain();
        expect(app1.findActiveComposer()).not.toBeNull();

        hangPath1 = '/ws/second-del-a.txt';
        app1.triggerNewSessionFromSidebar();
        await app1.drain();
        expect(app1.getNewSessionAttachmentPaths()).toEqual([
          '/ws/second-del-a.txt',
          '/ws/second-del-b.txt',
        ]);
        app1.removeNewSessionAttachment(0);
        await app1.drain();
        expect(app1.getNewSessionAttachmentPaths()).toEqual(['/ws/second-del-b.txt']);

        hangPath1 = '/ws/second-del-b.txt';
        app1.triggerSelectSessionFromSidebar(sessOther1.id);
        await app1.drain();
        app1.triggerNewSessionFromSidebar();
        await app1.drain();
        expect(app1.getNewSessionAttachmentPaths()).toEqual(['/ws/second-del-b.txt']);

        app1.removeNewSessionAttachment(0);
        await app1.drain();
        expect(app1.getNewSessionAttachmentPaths()).toEqual([]);
        app1.unmount();

        const app1After = mountHeadlessApp(mods1, {
          listSessions: async () => [sessCreated1, sessOther1],
          getSession: async (sid: string) =>
            makeEmptyDetail(sid === sessOther1.id ? sessOther1 : sessCreated1),
        });
        await app1After.drain();
        expect(app1After.findNewSessionInlineInput()!.props.value).toBe('第二份保留B');
        expect(app1After.getNewSessionAttachmentPaths()).toEqual([]);
        app1After.unmount();

        // 路径 2：新建失败恢复在校验中删除 A 后重挂、再删 B 后切会话往返
        const mods2 = await loadFreshAppModules();
        const sessOther2 = makeSession('sess_p2_other', 'p2-other');
        const deferredCreate2 = createDeferred<Session>();
        const deferredNsA = createDeferred<unknown>();
        const deferredNsB = createDeferred<unknown>();
        const app2First = mountHeadlessApp(mods2, {
          createSession: async () => deferredCreate2.promise,
        });
        await app2First.drain();
        await app2First
          .getNewSessionHandle()!
          .addAttachmentPaths(['/ws/newfail-del-a.txt', '/ws/newfail-del-b.txt']);
        await app2First.drain();
        (app2First.findNewSessionInlineInput()!.props.onChange as (next: string) => void)(
          '新建失败保留B',
        );
        await app2First.drain();
        (app2First.findNewSessionSendButton()!.props.onClick as () => void)();
        await flushMicrotasks(12);
        app2First.unmount();

        deferredCreate2.reject(new Error('Simulated p2 new failure'));
        await flushMicrotasks(16);

        const app2Second = mountHeadlessApp(mods2, {
          listSessions: async () => [sessOther2],
          getSession: async () => makeEmptyDetail(sessOther2),
          inspectAttachment: async (input: { path: string }) =>
            input.path === '/ws/newfail-del-a.txt' ? deferredNsA.promise : defaultInspect(input),
        });
        await app2Second.drain();
        expect(app2Second.getNewSessionAttachmentPaths()).toEqual([
          '/ws/newfail-del-a.txt',
          '/ws/newfail-del-b.txt',
        ]);
        app2Second.removeNewSessionAttachment(0);
        await app2Second.drain();
        expect(app2Second.getNewSessionAttachmentPaths()).toEqual(['/ws/newfail-del-b.txt']);
        app2Second.unmount();

        const app2Third = mountHeadlessApp(mods2, {
          listSessions: async () => [sessOther2],
          getSession: async () => makeEmptyDetail(sessOther2),
          inspectAttachment: async (input: { path: string }) =>
            input.path === '/ws/newfail-del-b.txt' ? deferredNsB.promise : defaultInspect(input),
        });
        await app2Third.drain();
        expect(app2Third.getNewSessionAttachmentPaths()).toEqual(['/ws/newfail-del-b.txt']);
        app2Third.removeNewSessionAttachment(0);
        await app2Third.drain();
        expect(app2Third.getNewSessionAttachmentPaths()).toEqual([]);

        app2Third.triggerSelectSessionFromSidebar(sessOther2.id);
        await app2Third.drain();
        app2Third.triggerNewSessionFromSidebar();
        await app2Third.drain();
        expect(app2Third.findNewSessionInlineInput()!.props.value).toBe('新建失败保留B');
        expect(app2Third.getNewSessionAttachmentPaths()).toEqual([]);
        app2Third.unmount();

        // 路径 3：已建会话首发失败恢复在校验中删除 A 后切往新建页再切回，及删 B 后重挂
        const mods3 = await loadFreshAppModules();
        const sessInit3 = makeSession('sess_p3_init', 'p3-init');
        const sessOther3 = makeSession('sess_p3_other', 'p3-other');
        const deferredEnsure3 = createDeferred<void>();
        const deferredInitA = createDeferred<unknown>();
        const deferredInitB = createDeferred<unknown>();
        const app3First = mountHeadlessApp(mods3, {
          createSession: async () => sessInit3,
          getSession: async () => makeEmptyDetail(sessInit3),
          ensureSessionEvents: async () => deferredEnsure3.promise,
        });
        await app3First.drain();
        await app3First
          .getNewSessionHandle()!
          .addAttachmentPaths(['/ws/initfail-del-a.txt', '/ws/initfail-del-b.txt']);
        await app3First.drain();
        (app3First.findNewSessionInlineInput()!.props.onChange as (next: string) => void)(
          '已建失败保留B',
        );
        await app3First.drain();
        (app3First.findNewSessionSendButton()!.props.onClick as () => void)();
        await flushMicrotasks(16);
        await app3First.drain();
        expect(app3First.findActiveComposer()).not.toBeNull();
        app3First.unmount();

        deferredEnsure3.reject(new Error('Simulated p3 init failure'));
        await flushMicrotasks(16);

        let hangInitPath: string | null = '/ws/initfail-del-a.txt';
        const app3Second = mountHeadlessApp(mods3, {
          listSessions: async () => [sessInit3, sessOther3],
          getSession: async (sid: string) =>
            makeEmptyDetail(sid === sessOther3.id ? sessOther3 : sessInit3),
          inspectAttachment: async (input: { path: string }) => {
            if (hangInitPath && input.path === hangInitPath) {
              return input.path === '/ws/initfail-del-a.txt'
                ? deferredInitA.promise
                : deferredInitB.promise;
            }
            return defaultInspect(input);
          },
        });
        await app3Second.drain();
        expect(app3Second.getActiveAttachmentPaths()).toEqual([
          '/ws/initfail-del-a.txt',
          '/ws/initfail-del-b.txt',
        ]);
        app3Second.removeActiveAttachment(0);
        await app3Second.drain();
        expect(app3Second.getActiveAttachmentPaths()).toEqual(['/ws/initfail-del-b.txt']);

        hangInitPath = '/ws/initfail-del-b.txt';
        app3Second.triggerNewSessionFromSidebar();
        await app3Second.drain();
        app3Second.triggerSelectSessionFromSidebar(sessInit3.id);
        await app3Second.drain();
        expect(app3Second.getActiveAttachmentPaths()).toEqual(['/ws/initfail-del-b.txt']);

        app3Second.removeActiveAttachment(0);
        await app3Second.drain();
        expect(app3Second.getActiveAttachmentPaths()).toEqual([]);
        app3Second.unmount();

        const app3Third = mountHeadlessApp(mods3, {
          listSessions: async () => [sessInit3, sessOther3],
          getSession: async (sid: string) =>
            makeEmptyDetail(sid === sessOther3.id ? sessOther3 : sessInit3),
        });
        await app3Third.drain();
        expect(app3Third.findActiveInlineInput()!.props.value).toBe('已建失败保留B');
        expect(app3Third.getActiveAttachmentPaths()).toEqual([]);
        app3Third.unmount();
      },
    );
  });

  it('会话已建但订阅挂起时清空并手动重输相同正文不混入首发旧附件且再清空后成对恢复', async () => {
    await runHeadlessAppScenario(
      async ({
        loadFreshAppModules,
        createDeferred,
        makeSession,
        makeEmptyDetail,
        flushMicrotasks,
        mountHeadlessApp,
      }) => {
        const mods = await loadFreshAppModules();
        const sess = makeSession('sess_retype_same', 'retype-same');
        const deferredEnsure = createDeferred<void>();
        const app1 = mountHeadlessApp(mods, {
          createSession: async () => sess,
          getSession: async () => makeEmptyDetail(sess),
          ensureSessionEvents: async () => deferredEnsure.promise,
        });
        await app1.drain();
        await app1
          .getNewSessionHandle()!
          .addAttachmentPaths(['/ws/retype-old-1.txt', '/ws/retype-old-2.txt']);
        await app1.drain();
        (app1.findNewSessionInlineInput()!.props.onChange as (next: string) => void)(
          '一模一样的原稿',
        );
        await app1.drain();
        (app1.findNewSessionSendButton()!.props.onClick as () => void)();
        await flushMicrotasks(16);
        await app1.drain();
        expect(app1.findActiveComposer()).not.toBeNull();

        (app1.findActiveInlineInput()!.props.onChange as (next: string) => void)('');
        await app1.drain();
        (app1.findActiveInlineInput()!.props.onChange as (next: string) => void)(
          '一模一样的原稿',
        );
        await app1.drain();
        app1.unmount();

        const app2 = mountHeadlessApp(mods, {
          listSessions: async () => [sess],
          getSession: async () => makeEmptyDetail(sess),
        });
        await app2.drain();

        deferredEnsure.reject(new Error('Simulated ensure fail after manual retype'));
        await flushMicrotasks(16);
        await app2.drain();

        expect(app2.findActiveInlineInput()!.props.value).toBe('一模一样的原稿');
        expect(app2.getActiveAttachmentPaths()).toEqual([]);
        const banner = app2.findActiveErrorBanner();
        expect((banner?.props.error as Error)?.message).toBe(
          'Simulated ensure fail after manual retype',
        );
        (banner!.props.onDismiss as () => void)();
        await app2.drain();
        expect(app2.findActiveErrorBanner()).toBeNull();

        (app2.findActiveInlineInput()!.props.onChange as (next: string) => void)('');
        await flushMicrotasks(12);
        await app2.drain();
        expect(app2.findActiveInlineInput()!.props.value).toBe('一模一样的原稿');
        expect(app2.getActiveAttachmentPaths()).toEqual([
          '/ws/retype-old-1.txt',
          '/ws/retype-old-2.txt',
        ]);
        expect(app2.findActiveErrorBanner()).toBeNull();
        app2.unmount();
      },
    );
  });

  it('图片解码在 Composer 卸载后拒绝或完成时不改写旧实例路径也不触发路径回调', async () => {
    await runHeadlessAppScenario(
      async ({
        loadFreshAppModules,
        createDeferred,
        flushMicrotasks,
        mountStandaloneComposer,
      }) => {
        const origImage = globalThis.Image;
        const origFetch = globalThis.fetch;
        try {
          const mods = await loadFreshAppModules();
          const imageInspectResult = {
            state: 'ok' as const,
            attachment: {
              id: 'att_img_preview',
              kind: 'image' as const,
              path: '/ws/resolved-preview.png',
              name: 'preview.png',
              sha256: 'sha_img_preview',
              sizeBytes: 128,
              mimeType: 'image/png',
              createdAt: '2026-11-28T00:00:00.000Z',
            },
            imageDataUrl: 'data:image/png;base64,AA==',
            message: null,
          };

          const fetchSpy = vi.fn();
          globalThis.fetch = fetchSpy;
          // 解码失败留在缩略图层，卸载后的回执不得写回。
          const deferredDecodeReject = createDeferred<void>();
          const decodeReject = vi.fn(() => deferredDecodeReject.promise);
          globalThis.Image = class { decode = decodeReject; } as unknown as typeof Image;
          const pathSpyA = vi.fn();
          const compA = mountStandaloneComposer(mods, {
            inspectAttachment: async () => imageInspectResult,
            onAttachmentPathsChange: pathSpyA,
          });
          const handleA = compA.handle()!;
          expect(handleA).not.toBeNull();
          const addPromiseA = handleA.addAttachmentPaths(['/ws/raw-preview-a.png']);
          await flushMicrotasks(12);
          expect(decodeReject).toHaveBeenCalledTimes(1);
          expect(pathSpyA).toHaveBeenCalledTimes(1);
          expect(pathSpyA).toHaveBeenLastCalledWith(['/ws/raw-preview-a.png']);
          pathSpyA.mockClear();

          compA.unmount();
          deferredDecodeReject.reject(new Error('卸载后解码失败'));
          const addResultA = await addPromiseA;
          expect(addResultA).toBe(false);
          expect(pathSpyA).not.toHaveBeenCalled();
          expect(handleA.getAttachmentPaths?.()).toEqual(['/ws/raw-preview-a.png']);

          const deferredDecodeResolve = createDeferred<void>();
          const decodeResolve = vi.fn(() => deferredDecodeResolve.promise);
          globalThis.Image = class { decode = decodeResolve; } as unknown as typeof Image;
          const pathSpyB = vi.fn();
          const compB = mountStandaloneComposer(mods, {
            inspectAttachment: async () => ({
              ...imageInspectResult,
              attachment: {
                ...imageInspectResult.attachment,
                path: '/ws/resolved-preview-b.png',
              },
            }),
            onAttachmentPathsChange: pathSpyB,
          });
          const handleB = compB.handle()!;
          const addPromiseB = handleB.addAttachmentPaths(['/ws/raw-preview-b.png']);
          await flushMicrotasks(12);
          expect(decodeResolve).toHaveBeenCalledTimes(1);
          pathSpyB.mockClear();

          compB.unmount();
          deferredDecodeResolve.resolve(undefined);
          const addResultB = await addPromiseB;
          expect(addResultB).toBe(false);
          expect(fetchSpy).not.toHaveBeenCalled();
          expect(pathSpyB).not.toHaveBeenCalled();
          expect(handleB.getAttachmentPaths?.()).toEqual(['/ws/raw-preview-b.png']);
        } finally {
          (globalThis as { fetch?: typeof fetch }).fetch = origFetch;
          globalThis.Image = origImage;
        }
      },
    );
  });

  it('校验中删 A 并改写正文后重挂或切会话往返均保留新正文与剩余附件 B', async () => {
    await runHeadlessAppScenario(
      async ({
        loadFreshAppModules,
        createDeferred,
        makeSession,
        makeEmptyDetail,
        flushMicrotasks,
        mountHeadlessApp,
      }) => {
        const defaultInspect = (input: { path: string }) => {
          const fileName = input.path.replace(/\\/g, '/').split('/').at(-1) ?? 'file.txt';
          return Promise.resolve({
            state: 'ok' as const,
            attachment: {
              id: `att_${fileName}`,
              kind: 'text' as const,
              path: input.path,
              name: fileName,
              sha256: `sha_${fileName}`,
              sizeBytes: 12,
              mimeType: null,
              createdAt: '2026-11-28T00:00:00.000Z',
            },
            message: null,
          });
        };

        // 路径 1：新建失败恢复在校验中删除 A、改写正文，随后重挂根界面仍成对保留新正文与剩余 B
        const mods1 = await loadFreshAppModules();
        const deferredCreate1 = createDeferred<Session>();
        const deferredInspectNsA = createDeferred<unknown>();
        const app1First = mountHeadlessApp(mods1, {
          createSession: async () => deferredCreate1.promise,
        });
        await app1First.drain();
        await app1First
          .getNewSessionHandle()!
          .addAttachmentPaths(['/ws/newfail-edit-a.txt', '/ws/newfail-edit-b.txt']);
        await app1First.drain();
        (app1First.findNewSessionInlineInput()!.props.onChange as (next: string) => void)(
          '新建原稿',
        );
        await app1First.drain();
        (app1First.findNewSessionSendButton()!.props.onClick as () => void)();
        await flushMicrotasks(12);
        app1First.unmount();

        deferredCreate1.reject(new Error('Simulated new fail before edit'));
        await flushMicrotasks(16);

        const app1Second = mountHeadlessApp(mods1, {
          inspectAttachment: async (input: { path: string }) =>
            input.path === '/ws/newfail-edit-a.txt'
              ? deferredInspectNsA.promise
              : defaultInspect(input),
        });
        await app1Second.drain();
        expect(app1Second.getNewSessionAttachmentPaths()).toEqual([
          '/ws/newfail-edit-a.txt',
          '/ws/newfail-edit-b.txt',
        ]);
        app1Second.removeNewSessionAttachment(0);
        await app1Second.drain();
        expect(app1Second.getNewSessionAttachmentPaths()).toEqual(['/ws/newfail-edit-b.txt']);
        (app1Second.findNewSessionInlineInput()!.props.onChange as (next: string) => void)(
          '新建删A后改写正文',
        );
        await app1Second.drain();
        app1Second.unmount();

        const app1Third = mountHeadlessApp(mods1, {});
        await app1Third.drain();
        expect(app1Third.findNewSessionInlineInput()!.props.value).toBe('新建删A后改写正文');
        expect(app1Third.getNewSessionAttachmentPaths()).toEqual(['/ws/newfail-edit-b.txt']);
        app1Third.unmount();

        // 路径 2：已建会话首发失败恢复在校验中删除 A、改写正文，随后切走并切回仍保留新正文与剩余 B
        const mods2 = await loadFreshAppModules();
        const sessInit2 = makeSession('sess_edit_rec_2', 'edit-rec-2');
        const deferredEnsure2 = createDeferred<void>();
        const deferredInspectInitA = createDeferred<unknown>();
        const app2First = mountHeadlessApp(mods2, {
          createSession: async () => sessInit2,
          getSession: async () => makeEmptyDetail(sessInit2),
          ensureSessionEvents: async () => deferredEnsure2.promise,
        });
        await app2First.drain();
        await app2First
          .getNewSessionHandle()!
          .addAttachmentPaths(['/ws/initfail-edit-a.txt', '/ws/initfail-edit-b.txt']);
        await app2First.drain();
        (app2First.findNewSessionInlineInput()!.props.onChange as (next: string) => void)(
          '首发原稿',
        );
        await app2First.drain();
        (app2First.findNewSessionSendButton()!.props.onClick as () => void)();
        await flushMicrotasks(16);
        await app2First.drain();
        expect(app2First.findActiveComposer()).not.toBeNull();
        app2First.unmount();

        deferredEnsure2.reject(new Error('Simulated init fail before edit'));
        await flushMicrotasks(16);

        let hangInitEditA = true;
        const app2Second = mountHeadlessApp(mods2, {
          listSessions: async () => [sessInit2],
          getSession: async (sid: string) => (sid === sessInit2.id ? makeEmptyDetail(sessInit2) : null),
          inspectAttachment: async (input: { path: string }) =>
            hangInitEditA && input.path === '/ws/initfail-edit-a.txt'
              ? deferredInspectInitA.promise
              : defaultInspect(input),
        });
        await app2Second.drain();
        expect(app2Second.getActiveAttachmentPaths()).toEqual([
          '/ws/initfail-edit-a.txt',
          '/ws/initfail-edit-b.txt',
        ]);
        app2Second.removeActiveAttachment(0);
        await app2Second.drain();
        expect(app2Second.getActiveAttachmentPaths()).toEqual(['/ws/initfail-edit-b.txt']);
        (app2Second.findActiveInlineInput()!.props.onChange as (next: string) => void)(
          '首发删A后改写正文',
        );
        await app2Second.drain();

        hangInitEditA = false;
        app2Second.triggerNewSessionFromSidebar();
        await app2Second.drain();
        app2Second.triggerSelectSessionFromSidebar(sessInit2.id);
        await app2Second.drain();
        expect(app2Second.findActiveInlineInput()!.props.value).toBe('首发删A后改写正文');
        expect(app2Second.getActiveAttachmentPaths()).toEqual(['/ws/initfail-edit-b.txt']);
        app2Second.unmount();
      },
    );
  });

  it('首发订阅挂起期间按草稿归属拦住原正文重复提交且允许改写下一条并正常发出', async () => {
    await runHeadlessAppScenario(
      async ({
        loadFreshAppModules,
        createDeferred,
        makeSession,
        makeEmptyDetail,
        flushMicrotasks,
        mountHeadlessApp,
      }) => {
        const mods1 = await loadFreshAppModules();
        const sess1 = makeSession('sess_dedup_init_1', 'dedup-init-1');
        const deferredEnsure1 = createDeferred<void>();
        const sendSpy1 = vi.fn().mockResolvedValue({});
        const app1 = mountHeadlessApp(mods1, {
          listSessions: async () => [sess1],
          getSession: async () => makeEmptyDetail(sess1),
          createSession: async () => sess1,
          ensureSessionEvents: async () => deferredEnsure1.promise,
          send: sendSpy1,
        });
        await app1.drain();
        await app1.getNewSessionHandle()!.addAttachmentPaths(['/ws/init-dedup-att.txt']);
        await app1.drain();
        (app1.findNewSessionInlineInput()!.props.onChange as (next: string) => void)(
          '首发待受理正文',
        );
        await app1.drain();
        (app1.findNewSessionSendButton()!.props.onClick as () => void)();
        await flushMicrotasks(16);
        await app1.drain();

        expect(app1.findActiveComposer()).not.toBeNull();
        expect(app1.findActiveInlineInput()!.props.value).toBe('首发待受理正文');
        const btn1 = app1.findActiveSendButton()!;
        expect(btn1.props.disabled).toBe(true);
        (btn1.props.onClick as () => void)();
        await flushMicrotasks(12);
        await app1.drain();
        expect(sendSpy1).not.toHaveBeenCalled();
        expect(app1.findActiveInlineInput()!.props.value).toBe('首发待受理正文');
        app1.unmount();

        // 重挂后订阅仍挂起：同一首发草稿保持防重锁定
        const sendSpy1b = vi.fn().mockResolvedValue({});
        const app1b = mountHeadlessApp(mods1, {
          listSessions: async () => [sess1],
          getSession: async () => makeEmptyDetail(sess1),
          send: sendSpy1b,
        });
        await app1b.drain();
        expect(app1b.findActiveInlineInput()!.props.value).toBe('首发待受理正文');
        const btn1b = app1b.findActiveSendButton()!;
        expect(btn1b.props.disabled).toBe(true);
        (btn1b.props.onClick as () => void)();
        await flushMicrotasks(12);
        expect(sendSpy1b).not.toHaveBeenCalled();

        // 放行订阅后：原请求携带首发 requestId 与附件唯一发送，且自动清空未改写的首发正文
        deferredEnsure1.resolve();
        await flushMicrotasks(20);
        await app1b.drain();
        expect(sendSpy1).toHaveBeenCalledTimes(1);
        expect(sendSpy1).toHaveBeenCalledWith(
          expect.objectContaining({
            sessionId: sess1.id,
            text: '首发待受理正文',
            requestId: expect.any(String),
            attachments: [expect.objectContaining({ path: '/ws/init-dedup-att.txt' })],
          }),
        );
        expect(sendSpy1b).not.toHaveBeenCalled();
        expect(app1b.findActiveInlineInput()!.props.value).toBe('');
        app1b.unmount();

        // 允许用户在订阅挂起期间改写并提交 genuinely 新的下一条消息
        const mods2 = await loadFreshAppModules();
        const sess2 = makeSession('sess_dedup_next_2', 'dedup-next-2');
        const deferredEnsure2 = createDeferred<void>();
        const sendSpy2 = vi.fn().mockResolvedValue({});
        let ensureCalls2 = 0;
        const app2 = mountHeadlessApp(mods2, {
          listSessions: async () => [sess2],
          getSession: async () => makeEmptyDetail(sess2),
          createSession: async () => sess2,
          ensureSessionEvents: async () => {
            ensureCalls2 += 1;
            if (ensureCalls2 === 1) {
              return deferredEnsure2.promise;
            }
          },
          send: sendSpy2,
        });
        await app2.drain();
        (app2.findNewSessionInlineInput()!.props.onChange as (next: string) => void)('首发A');
        await app2.drain();
        (app2.findNewSessionSendButton()!.props.onClick as () => void)();
        await flushMicrotasks(16);
        await app2.drain();

        expect(app2.findActiveSendButton()!.props.disabled).toBe(true);
        (app2.findActiveInlineInput()!.props.onChange as (next: string) => void)(
          '我要写下一条消息',
        );
        await app2.drain();
        const nextBtn = app2.findActiveSendButton()!;
        expect(nextBtn.props.disabled).toBe(false);
        (nextBtn.props.onClick as () => void)();
        await flushMicrotasks(16);
        await app2.drain();
        expect(sendSpy2).toHaveBeenCalledTimes(1);
        expect(sendSpy2).toHaveBeenCalledWith(
          expect.objectContaining({
            sessionId: sess2.id,
            text: '我要写下一条消息',
          }),
        );
        deferredEnsure2.resolve();
        await flushMicrotasks(16);
        expect(sendSpy2).toHaveBeenCalledTimes(2);
        app2.unmount();
      },
    );
  });
});
