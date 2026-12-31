import type * as ReactModule from 'react';
import { vi } from 'vitest';
import type { NewSessionViewProps } from '../../../src/renderer/src/components/chat/NewSessionView';
import type { ComposerHandle } from '../../../src/renderer/src/components/chat/Composer';
import type { LeftSidebarProps } from '../../../src/renderer/src/components/sidebar/LeftSidebar';
import type {
  ProviderConfigPublic,
  Session,
  SessionDetail,
} from '../../../src/shared/contracts';
import type { ModelMetadata } from '../../../src/renderer/src/types/bridge';
import {
  createHookRuntime,
  findElementNode,
  getActiveHookRuntime,
  setActiveHookRuntime,
} from './headless-react-harness';

export interface HeadlessAppModules {
  App: ReactModule.FC<Record<string, never>>;
  NewSessionView: ReactModule.FC<NewSessionViewProps>;
  Composer: unknown;
  ComposerAttachments: unknown;
  InlineMarkdownInput: unknown;
  ErrorBanner: unknown;
  IconButton: unknown;
  LeftSidebar: unknown;
  TimelineList: unknown;
  getLiveSessionDraftRevision: (sessionId: string) => number;
}

export interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

export const runHeadlessAppScenario = async (
  scenario: (ctx: {
    loadFreshAppModules: () => Promise<HeadlessAppModules>;
    createDeferred: <T>() => Deferred<T>;
    makeSession: (id: string, title?: string) => Session;
    makeEmptyDetail: (session: Session) => SessionDetail;
    flushMicrotasks: (ticks?: number) => Promise<void>;
    mountHeadlessApp: (
      mods: HeadlessAppModules,
      bridgeOverrides: Record<string, unknown>,
    ) => {
      tree: () => unknown;
      renderOnce: () => unknown;
      drain: (cycles?: number) => Promise<void>;
      unmount: () => void;
      getNewSessionHandle: () => ComposerHandle | null;
      getNewSessionComposerTree: () => unknown;
      getActiveComposerHandle: () => ComposerHandle | null;
      findNewSessionComposer: () => ReactModule.ReactElement<Record<string, unknown>> | null;
      findNewSessionInlineInput: () => ReactModule.ReactElement<Record<string, unknown>> | null;
      findNewSessionSendButton: () => ReactModule.ReactElement<Record<string, unknown>> | null;
      getNewSessionAttachmentPaths: () => string[];
      removeNewSessionAttachment: (index?: number) => void;
      findNewSessionErrorBanner: () => ReactModule.ReactElement<Record<string, unknown>> | null;
      findActiveComposer: () => ReactModule.ReactElement<Record<string, unknown>> | null;
      findActiveInlineInput: () => ReactModule.ReactElement<Record<string, unknown>> | null;
      findActiveSendButton: () => ReactModule.ReactElement<Record<string, unknown>> | null;
      findActiveQueueButton: () => ReactModule.ReactElement<Record<string, unknown>> | null;
      getActiveComposerProps: () => Record<string, unknown> | undefined;
      getActiveAttachmentPaths: () => string[];
      removeActiveAttachment: (index?: number) => void;
      findActiveErrorBanner: () => ReactModule.ReactElement<Record<string, unknown>> | null;
      findActiveTimeline: () => ReactModule.ReactElement<Record<string, unknown>> | null;
      getLeftSidebarProps: () => LeftSidebarProps | undefined;
      triggerNewSessionFromSidebar: () => void;
      triggerSelectSessionFromSidebar: (sessionId: string) => void;
    };
    mountStandaloneComposer: (
      mods: HeadlessAppModules,
      options?: {
        inspectAttachment?: (input: { path: string }) => Promise<unknown>;
        onAttachmentPathsChange?: (paths: string[]) => void;
      },
    ) => {
      handle: () => ComposerHandle | null;
      renderOnce: () => void;
      unmount: () => void;
    };
  }) => Promise<void>,
) => {
  const prevWindow = (globalThis as { window?: unknown }).window;
  const prevDocument = (globalThis as { document?: unknown }).document;
  const prevRuntime = getActiveHookRuntime();

  const loadFreshAppModules = async (): Promise<HeadlessAppModules> => {
    vi.resetModules();
    const [
      appMod,
      newViewMod,
      composerMod,
      composerAttMod,
      inlineInputMod,
      bannerMod,
      iconBtnMod,
      leftSidebarMod,
      timelineMod,
    ] = await Promise.all([
      import('../../../src/renderer/src/App'),
      import('../../../src/renderer/src/components/chat/NewSessionView'),
      import('../../../src/renderer/src/components/chat/Composer'),
      import('../../../src/renderer/src/components/chat/ComposerAttachments'),
      import('../../../src/renderer/src/components/chat/InlineMarkdownInput'),
      import('../../../src/renderer/src/components/common/ErrorBanner'),
      import('../../../src/renderer/src/components/ui/IconButton'),
      import('../../../src/renderer/src/components/sidebar/LeftSidebar'),
      import('../../../src/renderer/src/components/chat/TimelineList'),
    ]);
    return {
      App: appMod.App,
      NewSessionView: newViewMod.NewSessionView,
      Composer: composerMod.Composer,
      ComposerAttachments: composerAttMod.ComposerAttachments,
      InlineMarkdownInput: inlineInputMod.InlineMarkdownInput,
      ErrorBanner: bannerMod.ErrorBanner,
      IconButton: iconBtnMod.IconButton,
      LeftSidebar: leftSidebarMod.LeftSidebar,
      TimelineList: timelineMod.TimelineList,
      getLiveSessionDraftRevision: appMod.getLiveSessionDraftRevision,
    };
  };

  const createDeferred = <T,>(): Deferred<T> => {
    let resolve!: (value: T) => void;
    let reject!: (err: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };

  const makeSession = (id: string, title = 'smoke-session'): Session => ({
    id,
    projectId: null,
    title,
    workspaceRoot: '/ws',
    status: 'idle',
    permissionMode: 'full',
    activeTurnId: null,
    draftText: '',
    draftUpdatedAt: null,
    kind: 'main',
    parentSessionId: null,
    providerId: 'prov1',
    modelId: 'model1',
    workMode: 'chat',
    archivedAt: null,
    pinnedAt: null,
    starredAt: null,
    sectionId: null,
    deletedAt: null,
    createdAt: '2026-11-28T00:00:00.000Z',
    updatedAt: '2026-11-28T00:00:00.000Z',
  });

  const makeEmptyDetail = (session: Session): SessionDetail => ({
    session,
    turns: [],
    messages: [],
    events: [],
    fileChanges: [],
    approvalAudits: [],
    usage: {
      sessionId: session.id,
      total: {
        callCount: 0,
        inputTokens: null,
        outputTokens: null,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        reasoningTokens: null,
        totalTokens: null,
        cacheHitRate: null,
      },
      main: {
        callCount: 0,
        inputTokens: null,
        outputTokens: null,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        reasoningTokens: null,
        totalTokens: null,
        cacheHitRate: null,
      },
      auxiliary: {
        callCount: 0,
        inputTokens: null,
        outputTokens: null,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        reasoningTokens: null,
        totalTokens: null,
        cacheHitRate: null,
      },
      latestMainTokensPerSecond: null,
      averageMainTokensPerSecond: null,
      contextWindow: {
        modelId: null,
        providerId: null,
        usedTokens: null,
        maxTokens: null,
        utilizationRatio: null,
        cacheReadTokens: null,
        uncachedInputTokens: null,
      },
      byTurn: {},
    },
    todos: [],
    goal: null,
    genuiPanels: [],
    queuedMessages: [],
    queuePaused: null,
    messageFeedback: {},
  });

  const providersFixture: ProviderConfigPublic[] = [
    {
      id: 'prov1',
      name: 'Mock Provider',
      protocol: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:9999/v1',
      defaultModelId: 'model1',
      hasApiKey: true,
      updatedAt: '2026-11-28T00:00:00.000Z',
    },
  ];
  const modelMetaFixture: ModelMetadata[] = [
    {
      providerId: 'prov1',
      modelId: 'model1',
      displayName: 'Model 1',
      contextWindowTokens: 128000,
      reasoningEfforts: [],
      defaultReasoningEffort: null,
      supportsStreaming: true,
      supportsReasoning: null,
      supportsToolCalling: true,
      inputModalities: ['text'],
    },
  ];

  const flushMicrotasks = async (ticks = 12) => {
    for (let i = 0; i < ticks; i += 1) {
      await Promise.resolve();
    }
  };

  const mountedApps = new Set<{ unmount: () => void }>();
  const mountHeadlessApp = (
    mods: HeadlessAppModules,
    bridgeOverrides: Record<string, unknown>,
  ) => {
    const localMap = new Map<string, string>();
    const sessionMap = new Map<string, string>();
    const activeTimers = new Set<ReturnType<typeof setTimeout>>();

    const makeStorage = (map: Map<string, string>) => ({
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => {
        map.set(k, v);
      },
      removeItem: (k: string) => {
        map.delete(k);
      },
    });

    const rootStyle = {
      setProperty: () => undefined,
      removeProperty: () => undefined,
    };
    const docEl = {
      dataset: {} as Record<string, string>,
      style: rootStyle,
      classList: { add: () => undefined, remove: () => undefined },
      appendChild: () => undefined,
      removeChild: () => undefined,
    };

    const rawBridge: Record<string, unknown> = {
      getAppInfo: async () => ({
        version: '0.1.0',
        platform: 'win32',
        dataDir: '/data',
        defaultWorkspace: '/ws',
        defaultWorkspaceDir: '/ws',
        isTestMode: false,
      }),
      getSettings: async () => ({
        fontSize: 14,
        theme: 'light',
        defaultPermissionMode: 'full',
        rememberPermissionMode: false,
        lastPermissionMode: null,
        defaultProviderId: 'prov1',
        defaultModelId: 'model1',
        accentColor: null,
        reasoningSliderEffect: 'minimal',
        reducedMotion: false,
        customTheme: { enabled: false, packId: 'neutral' },
      }),
      listProjects: async () => [],
      getActiveProject: async () => null,
      listSessions: async () => [],
      listSessionSections: async () => [],
      listProviderConfigs: async () => providersFixture,
      listModelMetadata: async () => modelMetaFixture,
      listPlugins: async () => ({ plugins: [] }),
      commandListOverview: async () => ({ workspaceRoot: '/ws', commands: [], updatedAt: '' }),
      commandResolve: async () => ({ matched: false }),
      getNewSessionDraft: async () => '',
      saveNewSessionDraft: async () => null,
      saveDraft: async () => null,
      inspectAttachment: async (input: { path: string }) => {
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
      setTitleBarOverlayColors: async () => null,
      memoryListHandoffs: async () => [],
      memorySubscribe: () => () => undefined,
      subscribeUpdaterStatus: () => () => undefined,
      subagentListProfiles: async () => [],
      subagentSubscribe: () => () => undefined,
      subagentGetState: async () => ({ runs: [], usage: null, approvals: [] }),
      layoutPatchMain: async () => null,
      getSession: async () => null,
      createSession: async () => makeSession('sess_default'),
      ensureSessionEvents: async () => undefined,
      subscribe: () => () => undefined,
      send: async () => ({}),
      ...bridgeOverrides,
    };

    (globalThis as { window?: unknown }).window = {
      innerWidth: 1280,
      innerHeight: 822,
      localStorage: makeStorage(localMap),
      sessionStorage: makeStorage(sessionMap),
      matchMedia: () => ({
        matches: false,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      }),
      getComputedStyle: () => ({
        getPropertyValue: () => '',
        backgroundColor: '',
      }),
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => true,
      requestAnimationFrame: (cb: (ts: number) => void) => {
        queueMicrotask(() => cb(0));
        return 1;
      },
      cancelAnimationFrame: () => undefined,
      setTimeout: (fn: () => void, ms?: number) => {
        const id = globalThis.setTimeout(fn, ms);
        activeTimers.add(id);
        return id;
      },
      clearTimeout: (id: ReturnType<typeof setTimeout>) => {
        activeTimers.delete(id);
        globalThis.clearTimeout(id);
      },
      jiushililu: rawBridge,
    };
    (globalThis as { document?: unknown }).document = {
      documentElement: docEl,
      body: docEl,
      createElement: () => ({ style: {}, remove: () => undefined }),
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    };

    const harness = createHookRuntime();
    let newSessionComposerHarness: ReturnType<typeof createHookRuntime> | null = null;
    let activeComposerHarness: ReturnType<typeof createHookRuntime> | null = null;
    let activeComposerSessionId: string | null = null;
    let latestTree: unknown = null;
    let latestNewSessionTree: unknown = null;
    let latestNewSessionComposerTree: unknown = null;
    let latestActiveComposerTree: unknown = null;
    let attachedNewComposerRef: { current: ComposerHandle | null } | null = null;
    let attachedActiveComposerRef: { current: ComposerHandle | null } | null = null;

    const renderComposerNode = (
      props: Record<string, unknown>,
      refVal: unknown,
    ): unknown => {
      const comp = mods.Composer as unknown as
        | ((p: Record<string, unknown>) => unknown)
        | { render: (p: Record<string, unknown>, r: unknown) => unknown };
      if (typeof comp === 'function') {
        return comp({ ...props, ref: refVal });
      }
      return comp.render(props, refVal);
    };

    const extractComposerRef = (
      composerEl: ReactModule.ReactElement<Record<string, unknown>> | null,
    ): { current: ComposerHandle | null } | null => {
      if (!composerEl) return null;
      const rawRef =
        (composerEl.props.ref as unknown) ??
        ((composerEl as unknown as { ref?: unknown }).ref);
      return rawRef && typeof rawRef === 'object' && 'current' in (rawRef as object)
        ? (rawRef as { current: ComposerHandle | null })
        : null;
    };

    const releaseNewComposer = () => {
      newSessionComposerHarness?.cleanupEffects();
      newSessionComposerHarness = null;
      latestNewSessionComposerTree = null;
      if (attachedNewComposerRef) attachedNewComposerRef.current = null;
      attachedNewComposerRef = null;
    };

    const releaseActiveComposer = () => {
      activeComposerHarness?.cleanupEffects();
      activeComposerHarness = null;
      activeComposerSessionId = null;
      latestActiveComposerTree = null;
      if (attachedActiveComposerRef) attachedActiveComposerRef.current = null;
      attachedActiveComposerRef = null;
    };

    const getAttachmentPathsFromTree = (composerTree: unknown): string[] => {
      if (!composerTree) return [];
      const attEl = findElementNode(
        composerTree,
        (el) => el.type === mods.ComposerAttachments,
      );
      const items =
        (attEl?.props.items as
          | Array<{ attachment?: { path?: string }; path?: string }>
          | undefined) ?? [];
      return items.map((item) => item.attachment?.path ?? item.path ?? '');
    };

    const removeAttachmentFromTree = (composerTree: unknown, index = 0) => {
      if (!composerTree) return;
      const attEl = findElementNode(
        composerTree,
        (el) => el.type === mods.ComposerAttachments,
      );
      const items = (attEl?.props.items as Array<{ localId?: string }> | undefined) ?? [];
      const target = items[index];
      if (target?.localId) {
        (attEl?.props.onRemove as ((id: string) => void) | undefined)?.(target.localId);
      }
    };

    const renderOnce = () => {
      setActiveHookRuntime(harness.runtime);
      harness.beginRender();
      latestTree = (mods.App as ReactModule.FC<Record<string, never>>)({});
      const newViewEl = findElementNode(latestTree, (el) => el.type === mods.NewSessionView);
      if (newViewEl) {
        releaseActiveComposer();
        latestNewSessionTree = (mods.NewSessionView as ReactModule.FC<NewSessionViewProps>)(
          newViewEl.props as unknown as NewSessionViewProps,
        );
        const innerComposer = findElementNode(latestNewSessionTree, (el) => el.type === mods.Composer);
        if (innerComposer) {
          if (!newSessionComposerHarness) {
            newSessionComposerHarness = createHookRuntime();
          }
          const refObj = extractComposerRef(innerComposer);
          attachedNewComposerRef = refObj;
          setActiveHookRuntime(newSessionComposerHarness.runtime);
          newSessionComposerHarness.beginRender();
          latestNewSessionComposerTree = renderComposerNode(
            innerComposer.props as Record<string, unknown>,
            refObj,
          );
          newSessionComposerHarness.flushEffects();
        } else {
          releaseNewComposer();
        }
      } else {
        releaseNewComposer();
        latestNewSessionTree = null;
        const activeComposer = findElementNode(latestTree, (el) => el.type === mods.Composer);
        if (activeComposer) {
          const nextSid = (activeComposer.props.sessionId as string | null | undefined) ?? null;
          if (!activeComposerHarness || activeComposerSessionId !== nextSid) {
            releaseActiveComposer();
            activeComposerHarness = createHookRuntime();
            activeComposerSessionId = nextSid;
          }
          const refObj = extractComposerRef(activeComposer);
          attachedActiveComposerRef = refObj;
          setActiveHookRuntime(activeComposerHarness.runtime);
          activeComposerHarness.beginRender();
          latestActiveComposerTree = renderComposerNode(
            activeComposer.props as Record<string, unknown>,
            refObj,
          );
          activeComposerHarness.flushEffects();
        } else {
          releaseActiveComposer();
        }
      }
      setActiveHookRuntime(harness.runtime);
      harness.flushEffects();
      return latestTree;
    };

    const drain = async (cycles = 4) => {
      for (let i = 0; i < cycles; i += 1) {
        renderOnce();
        await flushMicrotasks(10);
      }
      renderOnce();
    };

    const unmount = () => {
      releaseNewComposer();
      releaseActiveComposer();
      setActiveHookRuntime(harness.runtime);
      harness.cleanupEffects();
      for (const t of activeTimers) {
        globalThis.clearTimeout(t);
      }
      activeTimers.clear();
    };

    const appHandle = {
      tree: () => latestTree,
      renderOnce,
      drain,
      unmount: () => {
        mountedApps.delete(appHandle);
        unmount();
      },
      getNewSessionHandle: () => attachedNewComposerRef?.current ?? null,
      getNewSessionComposerTree: () => latestNewSessionComposerTree,
      getActiveComposerHandle: () => attachedActiveComposerRef?.current ?? null,
      findNewSessionComposer: () =>
        latestNewSessionTree
          ? findElementNode(latestNewSessionTree, (el) => el.type === mods.Composer)
          : null,
      findNewSessionInlineInput: () =>
        latestNewSessionComposerTree
          ? findElementNode(
              latestNewSessionComposerTree,
              (el) => el.type === mods.InlineMarkdownInput,
            )
          : null,
      findNewSessionSendButton: () =>
        latestNewSessionComposerTree
          ? findElementNode(
              latestNewSessionComposerTree,
              (el) => el.type === mods.IconButton && el.props.label === '发送消息',
            )
          : null,
      getNewSessionAttachmentPaths: () => getAttachmentPathsFromTree(latestNewSessionComposerTree),
      removeNewSessionAttachment: (index = 0) =>
        removeAttachmentFromTree(latestNewSessionComposerTree, index),
      findNewSessionErrorBanner: () =>
        latestNewSessionTree
          ? findElementNode(latestNewSessionTree, (el) => el.type === mods.ErrorBanner)
          : null,
      findActiveComposer: () =>
        latestNewSessionTree
          ? null
          : findElementNode(latestTree, (el) => el.type === mods.Composer),
      findActiveInlineInput: () =>
        latestActiveComposerTree
          ? findElementNode(
              latestActiveComposerTree,
              (el) => el.type === mods.InlineMarkdownInput,
            )
          : null,
      findActiveSendButton: () =>
        latestActiveComposerTree
          ? findElementNode(
              latestActiveComposerTree,
              (el) => el.type === mods.IconButton && el.props.label === '发送消息',
            )
          : null,
      findActiveQueueButton: () =>
        latestActiveComposerTree
          ? findElementNode(
              latestActiveComposerTree,
              (el) =>
                el.type === mods.IconButton &&
                typeof el.props.label === 'string' &&
                el.props.label.includes('发送引导'),
            )
          : null,
      getActiveComposerProps: () =>
        (findElementNode(latestTree, (el) => el.type === mods.Composer)?.props as
          | Record<string, unknown>
          | undefined),
      getActiveAttachmentPaths: () => getAttachmentPathsFromTree(latestActiveComposerTree),
      removeActiveAttachment: (index = 0) =>
        removeAttachmentFromTree(latestActiveComposerTree, index),
      findActiveErrorBanner: () =>
        latestNewSessionTree
          ? null
          : findElementNode(latestTree, (el) => el.type === mods.ErrorBanner),
      findActiveTimeline: () =>
        latestNewSessionTree
          ? null
          : findElementNode(latestTree, (el) => el.type === mods.TimelineList),
      getLeftSidebarProps: () =>
        (findElementNode(latestTree, (el) => el.type === mods.LeftSidebar)?.props as
          | LeftSidebarProps
          | undefined),
      triggerNewSessionFromSidebar: () => {
        const sidebarEl = findElementNode(latestTree, (el) => el.type === mods.LeftSidebar);
        (sidebarEl?.props.onNewSession as ((pid?: string | null) => void) | undefined)?.();
      },
      triggerSelectSessionFromSidebar: (sessionId: string) => {
        const sidebarEl = findElementNode(latestTree, (el) => el.type === mods.LeftSidebar);
        (sidebarEl?.props.onSelectSession as ((sid: string) => void) | undefined)?.(sessionId);
      },
    };
    mountedApps.add(appHandle);
    return appHandle;
  };

  const mountStandaloneComposer = (
    mods: HeadlessAppModules,
    options?: {
      inspectAttachment?: (input: { path: string }) => Promise<unknown>;
      onAttachmentPathsChange?: (paths: string[]) => void;
    },
  ) => {
    const activeTimers = new Set<ReturnType<typeof setTimeout>>();
    const rootStyle = {
      setProperty: () => undefined,
      removeProperty: () => undefined,
    };
    const docEl = {
      dataset: {} as Record<string, string>,
      style: rootStyle,
      classList: { add: () => undefined, remove: () => undefined },
      appendChild: () => undefined,
      removeChild: () => undefined,
    };
    (globalThis as { window?: unknown }).window = {
      innerWidth: 1280,
      innerHeight: 822,
      matchMedia: () => ({
        matches: false,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      }),
      getComputedStyle: () => ({
        getPropertyValue: () => '',
        backgroundColor: '',
      }),
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => true,
      requestAnimationFrame: (cb: (ts: number) => void) => {
        queueMicrotask(() => cb(0));
        return 1;
      },
      cancelAnimationFrame: () => undefined,
      setTimeout: (fn: () => void, ms?: number) => {
        const id = globalThis.setTimeout(fn, ms);
        activeTimers.add(id);
        return id;
      },
      clearTimeout: (id: ReturnType<typeof setTimeout>) => {
        activeTimers.delete(id);
        globalThis.clearTimeout(id);
      },
      jiushililu: {
        inspectAttachment:
          options?.inspectAttachment ??
          (async (input: { path: string }) => {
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
          }),
      },
    };
    (globalThis as { document?: unknown }).document = {
      documentElement: docEl,
      body: docEl,
      createElement: () => ({ style: {}, remove: () => undefined }),
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    };

    const harness = createHookRuntime();
    const composerRef: { current: ComposerHandle | null } = { current: null };
    const renderOnce = () => {
      setActiveHookRuntime(harness.runtime);
      harness.beginRender();
      const comp = mods.Composer as unknown as
        | ((p: Record<string, unknown>) => unknown)
        | { render: (p: Record<string, unknown>, r: unknown) => unknown };
      const props: Record<string, unknown> = {
        workspaceRoot: '/ws',
        draft: '',
        onDraftChange: () => undefined,
        onSend: async () => undefined,
        permissionMode: 'full',
        onPermissionModeChange: () => undefined,
        workMode: 'chat',
        onWorkModeChange: () => undefined,
        goalContinuationEnabled: false,
        onGoalContinuationEnabledChange: () => undefined,
        queuedMessages: [],
        onRemoveQueuedMessage: () => undefined,
        providers: providersFixture,
        modelMetadata: modelMetaFixture,
        selectedProviderId: 'prov1',
        selectedModelId: 'model1',
        onSelectModel: () => undefined,
        reasoningEffort: null,
        onReasoningEffortChange: () => undefined,
        onOpenProviderSettings: () => undefined,
        onAttachmentPathsChange: options?.onAttachmentPathsChange,
      };
      if (typeof comp === 'function') {
        comp({ ...props, ref: composerRef });
      } else {
        comp.render(props, composerRef);
      }
      harness.flushEffects();
    };
    renderOnce();
    const handleObj = {
      handle: () => composerRef.current,
      renderOnce,
      unmount: () => {
        mountedApps.delete(handleObj);
        setActiveHookRuntime(harness.runtime);
        harness.cleanupEffects();
        for (const t of activeTimers) {
          globalThis.clearTimeout(t);
        }
        activeTimers.clear();
      },
    };
    mountedApps.add(handleObj);
    return handleObj;
  };

  try {
    await scenario({
      loadFreshAppModules,
      createDeferred,
      makeSession,
      makeEmptyDetail,
      flushMicrotasks,
      mountHeadlessApp,
      mountStandaloneComposer,
    });
  } finally {
    for (const appHandle of [...mountedApps]) {
      appHandle.unmount();
    }
    vi.resetModules();
    setActiveHookRuntime(prevRuntime);
    (globalThis as { window?: unknown }).window = prevWindow;
    (globalThis as { document?: unknown }).document = prevDocument;
  }
};
