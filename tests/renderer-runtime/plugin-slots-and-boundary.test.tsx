import type * as ReactModule from 'react';
import React from 'react';
import { renderToString } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setActiveLocale } from '../../src/shared/i18n/index.js';
import {
  HARDWARE_DIAGNOSTICS_PLUGIN_ID,
  HARDWARE_DIAGNOSTICS_SLOT_ID,
  type PluginConfigField,
  type PluginSummary,
} from '../../src/shared/plugin';
import {
  ErrorBoundary,
  buildErrorBoundaryDiagnostics,
  redactDiagnosticText,
} from '../../src/renderer/src/components/common/ErrorBoundary';
import {
  PluginConfigForm,
  buildPluginConfigPayload,
  createInitialConfigValues,
} from '../../src/renderer/src/components/plugins/PluginConfigForm';
import {
  PluginSlotRenderer,
  buildPickerInsertPayload,
  collectActivePluginUiSlots,
  parsePickerGridResponse,
} from '../../src/renderer/src/components/plugins/PluginSlotRenderer';
import { Button } from '../../src/renderer/src/components/ui/Button';

interface HookRuntime {
  useState: <T>(initial: T | (() => T)) => [T, (next: T | ((prev: T) => T)) => void];
  useRef: <T>(initial: T) => { current: T };
  useCallback: <T extends (...args: never[]) => unknown>(fn: T, deps: unknown[]) => T;
  useMemo: <T>(fn: () => T, deps: unknown[]) => T;
  useEffect: (run: () => (() => void) | undefined, deps?: unknown[]) => void;
  useLayoutEffect: (run: () => (() => void) | undefined, deps?: unknown[]) => void;
  useId: () => string;
  useContext: <T>(ctx: ReactModule.Context<T>) => T;
}

let activeRuntime: HookRuntime | null = null;

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof ReactModule>('react');
  const hooks = {
    useState: ((initial: unknown) =>
      activeRuntime ? activeRuntime.useState(initial) : actual.useState(initial)) as typeof actual.useState,
    useRef: ((initial: unknown) =>
      activeRuntime ? activeRuntime.useRef(initial) : actual.useRef(initial)) as typeof actual.useRef,
    useCallback: ((fn: (...args: never[]) => unknown, deps: unknown[]) =>
      activeRuntime ? activeRuntime.useCallback(fn, deps) : actual.useCallback(fn, deps)) as typeof actual.useCallback,
    useMemo: ((fn: () => unknown, deps: unknown[]) =>
      activeRuntime ? activeRuntime.useMemo(fn, deps) : actual.useMemo(fn, deps)) as typeof actual.useMemo,
    useEffect: ((run: () => (() => void) | undefined, deps?: unknown[]) =>
      activeRuntime ? activeRuntime.useEffect(run, deps) : actual.useEffect(run, deps)) as typeof actual.useEffect,
    useLayoutEffect: ((run: () => (() => void) | undefined, deps?: unknown[]) =>
      activeRuntime
        ? activeRuntime.useLayoutEffect(run, deps)
        : actual.useLayoutEffect(run, deps)) as typeof actual.useLayoutEffect,
    useId: (() =>
      activeRuntime ? activeRuntime.useId() : actual.useId()) as typeof actual.useId,
    useContext: ((ctx: ReactModule.Context<unknown>) =>
      activeRuntime ? activeRuntime.useContext(ctx) : actual.useContext(ctx)) as typeof actual.useContext,
    useSyncExternalStore: ((subscribe, getSnapshot, getServerSnapshot) => {
      if (!activeRuntime) return actual.useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
      const [, setSnapshot] = activeRuntime.useState(getSnapshot);
      activeRuntime.useEffect(() => subscribe(() => setSnapshot(getSnapshot())), [subscribe, getSnapshot]);
      return getSnapshot();
    }) as typeof actual.useSyncExternalStore,
  };
  const actualDefault =
    (actual as { default?: Record<string, unknown> }).default ?? (actual as Record<string, unknown>);
  return {
    ...actual,
    ...hooks,
    default: {
      ...actualDefault,
      ...hooks,
    },
  };
});

describe('ErrorBoundary 脱敏诊断与紧凑降级', () => {
  it('redactDiagnosticText 彻底脱敏密钥与用户目录路径', () => {
    const raw = [
      'Error with sk-1234567890abcdef and Bearer secret_jwt_token_value',
      'headers: api_key=my_secret_123, token: "tok_abc_999", password=\'pw123\', authorization=BasicXYZ',
      'Win backslash C:\\Users\\Alice\\AppData\\Local\\app.js',
      'Win slash C:/Users/Alice/workspace/index.ts',
      'macOS /Users/bob/Projects/demo/main.ts',
      'Linux /home/charlie/.config/app.json',
    ].join('\n');

    const safe = redactDiagnosticText(raw);
    expect(safe).not.toContain('sk-1234567890abcdef');
    expect(safe).not.toContain('secret_jwt_token_value');
    expect(safe).not.toContain('my_secret_123');
    expect(safe).not.toContain('tok_abc_999');
    expect(safe).not.toContain('pw123');
    expect(safe).not.toContain('BasicXYZ');
    expect(safe).not.toContain('Alice');
    expect(safe).not.toContain('bob');
    expect(safe).not.toContain('charlie');
    expect(safe).toContain('[REDACTED]');
    expect(safe).toContain('<USER_HOME>');
  });

  it('buildErrorBoundaryDiagnostics 输出可读 Markdown 并截断前 8 行非空组件栈', () => {
    const err = new Error('连接 sk-abcdefgh12345678 失败，路径 C:\\Users\\Alice\\plugin.js');
    const stack = Array.from({ length: 12 }, (_, idx) =>
      idx === 1
        ? '    at C:\\Users\\Alice\\Comp2.tsx:10:2'
        : `    at Comp${idx + 1} (line ${idx + 1})`,
    ).join('\n\n');

    const md = buildErrorBoundaryDiagnostics('插件「测试」· 面板', err, stack);
    expect(md).toContain('插件「测试」· 面板');
    expect(md).toContain('[REDACTED]');
    expect(md).toContain('<USER_HOME>');
    expect(md).not.toContain('sk-abcdefgh12345678');
    expect(md).not.toContain('Alice');
    expect(md).toContain('Comp8');
    expect(md).not.toContain('Comp9');
    expect(md).toContain('请勿自动猜测');
  });

  it('普通模式与紧凑模式支持 onAskAi 且仅填入不自动发送', () => {
    const onAskAi = vi.fn();

    const normalBoundary = new ErrorBoundary({
      region: '工作台',
      onAskAi,
      children: null,
    });
    normalBoundary.state = {
      error: new Error('sk-abcdefgh12345678 异常'),
      componentStack: '    at Widget (C:\\Users\\Alice\\Widget.tsx:1:1)',
      askedAi: false,
    };
    const normalHtml = renderToString(normalBoundary.render() as React.ReactElement);
    expect(normalHtml).toContain('交给 AI 排查');
    expect(normalHtml).not.toContain('已填入输入台（未发送）');

    normalBoundary.state = { ...normalBoundary.state, askedAi: true };
    const askedHtml = renderToString(normalBoundary.render() as React.ReactElement);
    expect(askedHtml).toContain('已填入输入台（未发送）');

    const compactBoundary = new ErrorBoundary({
      region: '插件「表情包」· 面板',
      onAskAi,
      compact: true,
      children: null,
    });
    compactBoundary.state = {
      error: new Error('炸了'),
      askedAi: false,
    };
    const compactHtml = renderToString(compactBoundary.render() as React.ReactElement);
    expect(compactHtml).toContain('插件「表情包」· 面板出错');
    expect(compactHtml).toContain('重试');
    expect(compactHtml).toContain('AI排查');
    expect(compactHtml).not.toContain('其余界面仍可使用');
  });
});

describe('PluginConfigForm 6 类配置字段与凭证安全', () => {
  const schema: PluginConfigField[] = [
    { key: 'endpoint', type: 'string', label: '服务地址', defaultValue: 'https://example.com' },
    { key: 'autoInsert', type: 'boolean', label: '自动插入', defaultValue: true },
    { key: 'maxCount', type: 'number', label: '最大数量', defaultValue: 20 },
    {
      key: 'layout',
      type: 'select',
      label: '布局模式',
      options: [
        { value: 'grid', label: '网格' },
        { value: 'list', label: '列表' },
      ],
      defaultValue: 'grid',
    },
    { key: 'assetDir', type: 'directory', label: '素材目录', defaultValue: '' },
    { key: 'apiToken', type: 'secret', label: '访问密钥', required: true },
  ];

  it('SSR 完整渲染 6 类字段且绝不回显 secret 明文', () => {
    const html = renderToString(<PluginConfigForm pluginId="demo-plugin" schema={schema} />);
    expect(html).toContain('服务地址');
    expect(html).toContain('type="text"');
    expect(html).toContain('自动插入');
    expect(html).toContain('type="checkbox"');
    expect(html).toContain('最大数量');
    expect(html).toContain('type="number"');
    expect(html).toContain('布局模式');
    expect(html).toContain('aria-label="布局模式"');
    expect(html).not.toContain('<select');
    expect(html).toContain('网格');
    expect(html).toContain('素材目录');
    expect(html).toContain('选择文件夹');
    expect(html).toContain('访问密钥');
    expect(html).toContain('type="password"');
    expect(html).toContain('清除密钥');
    expect(html).toContain('保存配置');
  });

  it('createInitialConfigValues 忽略 snapshot 中的 secret 明文', () => {
    const init = createInitialConfigValues(schema, {
      pluginId: 'demo-plugin',
      values: { endpoint: 'https://custom', apiToken: 'LEAKED_SECRET' },
      secretKeysSet: ['apiToken'],
      updatedAt: null,
    });
    expect(init.endpoint).toBe('https://custom');
    expect(init.apiToken).toBe('');
  });

  it('buildPluginConfigPayload 留空不发 secret、清除发空串、校验有限数字', () => {
    const keepRes = buildPluginConfigPayload(
      schema,
      { endpoint: 'https://a', autoInsert: true, maxCount: '10', layout: 'grid', assetDir: '/tmp' },
      { apiToken: '' },
      new Set(),
      new Set(['apiToken']),
    );
    expect(keepRes.ok).toBe(true);
    if (keepRes.ok) {
      expect(Object.prototype.hasOwnProperty.call(keepRes.values, 'apiToken')).toBe(false);
      expect(keepRes.values.maxCount).toBe(10);
    }

    const clearRes = buildPluginConfigPayload(
      schema,
      { endpoint: 'https://a', autoInsert: false, maxCount: '10', layout: 'list', assetDir: '' },
      { apiToken: '' },
      new Set(['apiToken']),
      new Set(['apiToken']),
    );
    expect(clearRes.ok).toBe(true);
    if (clearRes.ok) {
      expect(clearRes.values.apiToken).toBe('');
    }

    const badNum = buildPluginConfigPayload(
      schema,
      { endpoint: 'https://a', autoInsert: false, maxCount: 'Infinity', layout: 'list', assetDir: '' },
      { apiToken: 'new-secret' },
      new Set(),
      new Set(),
    );
    expect(badNum.ok).toBe(false);
    if (!badNum.ok) {
      expect(badNum.fieldErrors.maxCount).toContain('有效数字');
    }
  });
});

describe('collectActivePluginUiSlots 与 PluginSlotRenderer', () => {
  const plugins: PluginSummary[] = [
    {
      manifest: {
        id: 'active-pack',
        name: '启用插件',
        version: '1.0.0',
        kind: 'capability',
        description: '完整 UI 槽位示例',
        entry: 'index.mjs',
        uiSlots: [
          { slot: 'composer.toolbar', id: 'act-1', title: '快捷动作', uiKind: 'action', invokeMethod: 'run' },
          { slot: 'composer.toolbar', id: 'pick-1', title: '表情包', uiKind: 'picker-grid', invokeMethod: 'list' },
          { slot: 'header.status', id: 'badge-1', title: '同步状态', uiKind: 'status-badge', invokeMethod: 'status' },
          { slot: 'workbench.tab', id: 'pick-tab', title: '素材网格', uiKind: 'picker-grid', invokeMethod: 'list' },
          { slot: 'workbench.tab', id: 'kv-1', title: '运行指标', uiKind: 'key-value-panel', invokeMethod: 'inspect' },
          { slot: 'settings.page', id: 'cfg-1', title: '插件配置', uiKind: 'config-form' },
        ],
        configSchema: [{ key: 'token', type: 'secret', label: '密钥' }],
      },
      dir: '/plugins/active-pack',
      enabled: true,
      loadError: null,
      trustState: 'trusted',
    },
    {
      manifest: {
        id: 'legacy-voice',
        name: '旧语音插件',
        version: '1.0.0',
        kind: 'capability',
        description: '仅有 slots 无 uiSlots',
        slots: ['composer.toolbar'],
        entry: 'index.mjs',
      },
      dir: '/plugins/legacy-voice',
      enabled: true,
      loadError: null,
      trustState: 'builtin',
    },
    {
      manifest: {
        id: 'disabled-pack',
        name: '停用插件',
        version: '1.0.0',
        kind: 'bundle',
        description: 'disabled',
        uiSlots: [{ slot: 'composer.toolbar', id: 'x', title: '不应出现', uiKind: 'action' }],
      },
      dir: '/plugins/disabled',
      enabled: false,
      loadError: null,
      trustState: 'not-required',
    },
    {
      manifest: {
        id: 'error-pack',
        name: '报错插件',
        version: '1.0.0',
        kind: 'capability',
        description: 'loadError',
        entry: 'index.mjs',
        uiSlots: [{ slot: 'composer.toolbar', id: 'y', title: '不应出现', uiKind: 'action' }],
      },
      dir: '/plugins/error',
      enabled: true,
      loadError: '加载失败',
      trustState: 'trusted',
    },
    {
      manifest: {
        id: 'revoked-pack',
        name: '吊销插件',
        version: '1.0.0',
        kind: 'capability',
        description: 'revoked',
        entry: 'index.mjs',
        uiSlots: [{ slot: 'composer.toolbar', id: 'z', title: '不应出现', uiKind: 'action' }],
      },
      dir: '/plugins/revoked',
      enabled: true,
      loadError: null,
      trustState: 'revoked',
    },
  ];

  it('collectActivePluginUiSlots 严格过滤停用/报错/吊销与无 uiSlots 旧插件', () => {
    const toolbarItems = collectActivePluginUiSlots(plugins, 'composer.toolbar');
    expect(toolbarItems.map((i) => i.declaration.id)).toEqual(['act-1', 'pick-1']);

    const filtered = collectActivePluginUiSlots(plugins, 'composer.toolbar', {
      pluginId: 'active-pack',
      slotId: 'pick-1',
    });
    expect(filtered.map((i) => i.declaration.id)).toEqual(['pick-1']);
  });

  it('PluginSlotRenderer 渲染 5 种 uiKind 且无匹配时不渲染空壳', () => {
    const toolbarHtml = renderToString(
      <PluginSlotRenderer plugins={plugins} slot="composer.toolbar" />,
    );
    expect(toolbarHtml).toContain('快捷动作');
    expect(toolbarHtml).toContain('表情包');
    expect(toolbarHtml).not.toContain('不应出现');

    const statusHtml = renderToString(
      <PluginSlotRenderer plugins={plugins} slot="header.status" />,
    );
    expect(statusHtml).toContain('同步状态');
    expect(statusHtml).toContain('待检测');

    const workbenchHtml = renderToString(
      <PluginSlotRenderer plugins={plugins} slot="workbench.tab" />,
    );
    expect(workbenchHtml).toContain('素材网格');
    expect(workbenchHtml).toContain('搜索素材网格');
    expect(workbenchHtml).toContain('运行指标');

    const settingsHtml = renderToString(
      <PluginSlotRenderer plugins={plugins} slot="settings.page" />,
    );
    expect(settingsHtml).toContain('插件配置');
    expect(settingsHtml).toContain('type="password"');
    expect(settingsHtml).toContain('保存配置');

    const emptyHtml = renderToString(
      <PluginSlotRenderer plugins={plugins} slot="settings.page" filterPluginId="non-existent" />,
    );
    expect(emptyHtml).toBe('');
  });
});

describe('Plan 18 U01: 诊断脱敏全链路与 ErrorBoundary / PluginSlotRenderer 闭环', () => {
  it('redactDiagnosticText 覆盖带口令 URL、私密查询参数、PEM、各类 Token 与本机非主目录路径，同时保留主目录占位与普通文档链接', () => {
    // 保留脱敏规则的类型与长度要求，使用明显虚构的样例。
    const slackSample = 'xoxb-not-a-real-token';
    const raw = [
      'https://user:pass@host/path',
      'postgres://admin:secret@db.internal:5432/prod',
      'https://api.example.com/v1/items?token=abc&api_key=xyz',
      '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAsecretkeymaterial\n-----END RSA PRIVATE KEY-----',
      'jwt=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
      'aws=AKIAIOSFODNN7EXAMPLE',
      'gh=ghp_1234567890abcdef1234',
      'google=AIzaSyDaGmWKa4JsXZ-HjGw7ISLn_3namBG6',
      `slack=${slackSample}`,
      'file_uri=file:///F:/secret/a.ts',
      'file_home=file:///C:/Users/Alice/app.ts',
      'win_non_home=F:\\secret\\a.ts',
      'unc_path=\\\\srv\\share\\cfg.json',
      'posix_non_home=/opt/secret/x.ts',
      'win_home=C:\\Users\\Alice\\docs\\note.md',
      'mac_home=/Users/bob/Projects/demo.ts',
      'linux_home=/home/charlie/.config/cfg.json',
      'docs=https://example.com/docs',
    ].join('\n');

    const safe = redactDiagnosticText(raw);

    // 口令、查询密钥、PEM、各类云/平台 Token 不得残留
    expect(safe).not.toContain('pass@');
    expect(safe).not.toContain(':secret@');
    expect(safe).not.toContain('token=abc');
    expect(safe).not.toContain('api_key=xyz');
    expect(safe).not.toContain('MIIEowIBAAKCAQEAsecretkeymaterial');
    expect(safe).not.toContain('BEGIN RSA PRIVATE KEY');
    expect(safe).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(safe).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(safe).not.toContain('ghp_1234567890abcdef1234');
    expect(safe).not.toContain('AIzaSyDaGmWKa4JsXZ-HjGw7ISLn_3namBG6');
    expect(safe).not.toContain(slackSample);
    expect(safe).toContain('slack=[REDACTED]');

    // URL userinfo 脱敏后保留协议与主机结构
    expect(safe).toContain('https://user:[REDACTED]@host/path');
    expect(safe).toContain('postgres://admin:[REDACTED]@db.internal:5432/prod');
    expect(safe).toContain('https://api.example.com/v1/items');
    expect(safe).toContain('[REDACTED]');

    // 非主目录本地路径 / file:// / UNC 脱敏为 <LOCAL_PATH>，主目录路径脱敏为 <USER_HOME>
    expect(safe).not.toContain('F:\\secret\\a.ts');
    expect(safe).not.toContain('file:///F:/secret/a.ts');
    expect(safe).not.toContain('\\\\srv\\share\\cfg.json');
    expect(safe).not.toContain('/opt/secret/x.ts');
    expect(safe).not.toContain('Alice');
    expect(safe).not.toContain('bob');
    expect(safe).not.toContain('charlie');
    expect(safe).toContain('file_uri=<LOCAL_PATH>');
    expect(safe).toContain('win_non_home=<LOCAL_PATH>');
    expect(safe).toContain('unc_path=<LOCAL_PATH>');
    expect(safe).toContain('posix_non_home=<LOCAL_PATH>');
    expect(safe).toContain('<USER_HOME>/app.ts');
    expect(safe).toContain('win_home=<USER_HOME>\\docs\\note.md');
    expect(safe).toContain('mac_home=<USER_HOME>/Projects/demo.ts');
    expect(safe).toContain('linux_home=<USER_HOME>/.config/cfg.json');

    // 普通 https 文档链接原样保留
    expect(safe).toContain('https://example.com/docs');
  });

  it('buildErrorBoundaryDiagnostics 与 ErrorBoundary.render() 同时脱敏 region 与 error.message', () => {
    const rawRegion = '插件 F:\\secret\\panel.ts (https://u:pw@host/p)';
    const err = new Error(
      '连接 postgres://admin:secret@db.internal:5432/prod 失败 sk-1234567890abcdef F:\\secret\\err.ts',
    );
    const stack = '    at SecretWidget (F:\\secret\\widget.tsx:18:4)\n    at /opt/secret/x.ts:2:1';

    const diag = buildErrorBoundaryDiagnostics(rawRegion, err, stack);
    expect(diag).not.toContain('pw');
    expect(diag).not.toContain(':secret@');
    expect(diag).not.toContain('sk-1234567890abcdef');
    expect(diag).not.toContain('F:\\secret');
    expect(diag).not.toContain('/opt/secret');
    expect(diag).toContain('https://u:[REDACTED]@host/p');
    expect(diag).toContain('postgres://admin:[REDACTED]@db.internal:5432/prod');
    expect(diag).toContain('<LOCAL_PATH>');

    for (const compact of [false, true]) {
      const boundary = new ErrorBoundary({
        region: rawRegion,
        compact,
        onAskAi: vi.fn(),
        children: null,
      });
      boundary.state = {
        error: err,
        componentStack: stack,
        askedAi: false,
      };
      const html = renderToString(boundary.render() as React.ReactElement);
      expect(html).not.toContain(':pw@');
      expect(html).not.toContain(':secret@');
      expect(html).not.toContain('sk-1234567890abcdef');
      expect(html).not.toContain('F:\\secret');
      expect(html).toContain('&lt;LOCAL_PATH&gt;');
      expect(html).toContain('[REDACTED]');
    }
  });

  it('PluginSlotRenderer 将 region 与 onAskAi 回调均经 redactDiagnosticText 包装传给 ErrorBoundary', () => {
    const askAiSpy = vi.fn();
    const sensitivePlugins: PluginSummary[] = [
      {
        manifest: {
          id: 'sensitive-pack',
          name: '敏感插件 sk-1234567890abcdef',
          version: '1.0.0',
          kind: 'capability',
          description: '包含敏感名字的测试插件',
          entry: 'index.mjs',
          uiSlots: [
            {
              slot: 'workbench.tab',
              id: 'kv-secret',
              title: '面板 F:\\secret\\a.ts',
              uiKind: 'key-value-panel',
              invokeMethod: 'inspect',
            },
          ],
        },
        dir: '/plugins/sensitive-pack',
        enabled: true,
        loadError: null,
        trustState: 'trusted',
      },
    ];

    const rootEl = PluginSlotRenderer({
      plugins: sensitivePlugins,
      slot: 'workbench.tab',
      onAskAi: askAiSpy,
    }) as React.ReactElement<{ children?: React.ReactNode }>;

    const children = React.Children.toArray(rootEl.props.children) as Array<
      React.ReactElement<{ region?: string; onAskAi?: (diagnostics: string) => void }>
    >;
    expect(children.length).toBe(1);
    const boundaryEl = children[0]!;
    expect(boundaryEl.type).toBe(ErrorBoundary);
    expect(boundaryEl.props.region).toContain('[REDACTED]');
    expect(boundaryEl.props.region).toContain('<LOCAL_PATH>');
    expect(boundaryEl.props.region).not.toContain('sk-1234567890abcdef');
    expect(boundaryEl.props.region).not.toContain('F:\\secret\\a.ts');

    boundaryEl.props.onAskAi?.(
      '诊断文本 https://u:pw@host/p 路径 \\\\srv\\share\\cfg.json 密钥 ghp_1234567890abcdef1234',
    );
    expect(askAiSpy).toHaveBeenCalledTimes(1);
    const forwarded = askAiSpy.mock.calls[0]![0] as string;
    expect(forwarded).not.toContain(':pw@');
    expect(forwarded).not.toContain('\\\\srv\\share\\cfg.json');
    expect(forwarded).not.toContain('ghp_1234567890abcdef1234');
    expect(forwarded).toContain('https://u:[REDACTED]@host/p');
    expect(forwarded).toContain('<LOCAL_PATH>');
    expect(forwarded).toContain('[REDACTED]');
  });
});

describe('Plan 18 U09 & U10: PickerGrid 分页解析与 markdown/attach 严格互斥载荷', () => {
  it('parsePickerGridResponse 完整解析分页游标、总数、插入模式、标签与 insertPayload', () => {
    expect(parsePickerGridResponse(null)).toEqual({ items: [] });
    expect(parsePickerGridResponse('invalid')).toEqual({ items: [] });

    const parsed = parsePickerGridResponse({
      configured: true,
      hasMore: true,
      nextCursor: 24,
      totalCount: 60,
      insertMode: 'attach',
      emptyHint: '暂无贴纸',
      items: [
        { id: '', label: '缺失ID应跳过' },
        { id: 'only-id' },
        {
          id: 'sticker_1',
          label: '开心比心',
          previewDataUrl: 'data:image/png;base64,AA==',
          fileName: 'happy.png',
          mimeType: 'image/png',
          filePath: 'F:/stickers/happy.png',
          insertMode: 'attach',
          tags: ['开心', '', '比心'],
          aiTags: ['smile', '   ', 'heart'],
          insertPayload: {
            type: 'attach',
            filePath: 'F:/stickers/happy.png',
            fileName: 'happy.png',
            mimeType: 'image/png',
            label: '开心比心',
            tags: ['开心', '比心'],
            aiTags: ['smile', 'heart'],
          },
        },
        {
          id: 'sticker_2',
          label: '加油',
          insertMode: 'markdown',
          insertText: '![加油](jsll-sticker://pack/cheer)',
          insertPayload: {
            type: 'markdown',
            text: '![加油](jsll-sticker://pack/cheer)',
          },
        },
      ],
    });

    expect(parsed.configured).toBe(true);
    expect(parsed.hasMore).toBe(true);
    expect(parsed.nextCursor).toBe(24);
    expect(parsed.totalCount).toBe(60);
    expect(parsed.insertMode).toBe('attach');
    expect(parsed.emptyHint).toBe('暂无贴纸');
    expect(parsed.items).toHaveLength(2);
    expect(parsed.items[0]).toMatchObject({
      id: 'sticker_1',
      label: '开心比心',
      tags: ['开心', '比心'],
      aiTags: ['smile', 'heart'],
      insertPayload: {
        type: 'attach',
        filePath: 'F:/stickers/happy.png',
        fileName: 'happy.png',
        mimeType: 'image/png',
        label: '开心比心',
        tags: ['开心', '比心'],
        aiTags: ['smile', 'heart'],
      },
    });
    expect(parsed.items[1]?.insertPayload).toEqual({
      type: 'markdown',
      text: '![加油](jsll-sticker://pack/cheer)',
    });

    const lastPage = parsePickerGridResponse({
      hasMore: false,
      nextCursor: null,
      totalCount: 2,
      items: [{ id: 'end', label: '结尾' }],
    });
    expect(lastPage.hasMore).toBe(false);
    expect(lastPage.nextCursor).toBeNull();
    expect(lastPage.totalCount).toBe(2);
  });

  it('buildPickerInsertPayload 保证 markdown（纯文本）与 attach（图片附件）模式严格互斥', () => {
    const markdownFromPayload = buildPickerInsertPayload({
      id: 's1',
      label: '开心',
      previewDataUrl: 'data:image/png;base64,AA==',
      filePath: 'F:/stickers/s1.png',
      fileName: 's1.png',
      mimeType: 'image/png',
      tags: ['开心'],
      aiTags: ['happy'],
      insertPayload: {
        type: 'markdown',
        text: '![开心](jsll-sticker://pack/s1)',
        filePath: 'F:/stickers/s1.png',
      },
    });
    expect(markdownFromPayload).toEqual({
      mode: 'text',
      text: '![开心](jsll-sticker://pack/s1)',
    });
    expect('imageDataUrl' in markdownFromPayload).toBe(false);
    expect('filePath' in markdownFromPayload).toBe(false);
    expect('tags' in markdownFromPayload).toBe(false);
    expect('aiTags' in markdownFromPayload).toBe(false);

    const markdownFallback = buildPickerInsertPayload(
      {
        id: 's2',
        label: '抱拳',
        previewDataUrl: 'data:image/png;base64,BB==',
        filePath: 'F:/stickers/s2.png',
      },
      'markdown',
    );
    expect(markdownFallback).toEqual({
      mode: 'text',
      text: '[表情:抱拳]',
    });
    expect('imageDataUrl' in markdownFallback).toBe(false);
    expect('filePath' in markdownFallback).toBe(false);

    const attachPayload = buildPickerInsertPayload({
      id: 's3',
      label: '猫猫',
      previewDataUrl: 'data:image/png;base64,CC==',
      filePath: 'F:/stickers/cat.png',
      fileName: 'cat.png',
      mimeType: 'image/png',
      insertText: '不应出现的文本',
      tags: ['旧标签'],
      aiTags: ['old-ai'],
      insertPayload: {
        type: 'attach',
        text: '同样不应出现的文本',
        filePath: 'F:/stickers/cat-v2.png',
        fileName: 'cat-v2.png',
        mimeType: 'image/webp',
        label: '猫猫点头',
        tags: ['萌宠', '点头'],
        aiTags: ['cat', 'nod'],
      },
    });
    expect(attachPayload).toEqual({
      mode: 'attach',
      imageDataUrl: 'data:image/png;base64,CC==',
      filePath: 'F:/stickers/cat-v2.png',
      fileName: 'cat-v2.png',
      mimeType: 'image/webp',
      label: '猫猫点头',
      tags: ['萌宠', '点头'],
      aiTags: ['cat', 'nod'],
    });
    expect('text' in attachPayload).toBe(false);
    expect(attachPayload.text).toBeUndefined();
  });
});

interface TreeCompRec {
  states: unknown[];
  refs: Array<{ current: unknown }>;
  callbacks: Array<{ fn: (...args: never[]) => unknown; deps: unknown[] }>;
  memos: Array<{ value: unknown; deps: unknown[] }>;
  effects: Array<{ deps?: unknown[]; cleanup?: () => void }>;
  layoutEffects: Array<{ deps?: unknown[]; cleanup?: () => void }>;
  id: string;
  classInst?: React.Component<Record<string, unknown>, Record<string, unknown>>;
}

function depsEqual(a: unknown[] | undefined, b: unknown[] | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((v, i) => Object.is(v, b[i]));
}

function findEls(
  node: React.ReactNode,
  predicate: (el: React.ReactElement<Record<string, unknown>>) => boolean,
  out: Array<React.ReactElement<Record<string, unknown>>> = [],
): Array<React.ReactElement<Record<string, unknown>>> {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) findEls(child, predicate, out);
    return out;
  }
  if (!React.isValidElement(node)) return out;
  const el = node as React.ReactElement<Record<string, unknown>>;
  if (predicate(el)) out.push(el);
  if (el.props?.children !== undefined) {
    findEls(el.props.children as React.ReactNode, predicate, out);
  }
  return out;
}

function nodeText(node: React.ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(nodeText).join('');
  if (React.isValidElement<{ children?: React.ReactNode }>(node)) {
    return nodeText(node.props.children);
  }
  return '';
}

function mountBoundaryTree(initialEl: React.ReactElement) {
  const records = new Map<string, TreeCompRec>();
  let currentEl = initialEl;
  let tree: React.ReactNode = null;
  let dirty = false;
  let flushing = false;
  let nextId = 1;

  const scheduleFlush = () => {
    dirty = true;
    if (!flushing) flush();
  };

  const renderNode = (
    node: React.ReactNode,
    path: string,
    pendingEffects: Array<{ rec: TreeCompRec; idx: number; deps?: unknown[]; run: () => (() => void) | undefined }>,
  ): React.ReactNode => {
    if (node === null || node === undefined || typeof node === 'boolean') return node;
    if (typeof node === 'string' || typeof node === 'number') return node;
    if (Array.isArray(node)) {
      return node.map((child, idx) => {
        const keyPart = React.isValidElement(child) && child.key !== null ? `k:${String(child.key)}` : `i:${idx}`;
        return renderNode(child, `${path}/${keyPart}`, pendingEffects);
      });
    }
    if (!React.isValidElement(node)) return node;

    const type = node.type as unknown;
    const props = (node.props ?? {}) as Record<string, unknown>;
    if (type === React.Fragment || type === Symbol.for('react.fragment')) {
      return renderNode(props.children as React.ReactNode, `${path}/frag`, pendingEffects);
    }

    if (typeof type === 'string') {
      const nextChildren =
        props.children !== undefined
          ? renderNode(props.children as React.ReactNode, `${path}/${type}`, pendingEffects)
          : props.children;
      return React.cloneElement(node, undefined, nextChildren);
    }

    const typeObj = type as {
      prototype?: { isReactComponent?: unknown };
      getDerivedStateFromError?: (err: Error) => Record<string, unknown>;
      name?: string;
      $$typeof?: symbol;
      render?: (p: unknown, r: unknown) => React.ReactNode;
    };

    if (typeof type === 'function' && typeObj.prototype?.isReactComponent) {
      const compKey = `${path}:${typeObj.name || 'Class'}`;
      let rec = records.get(compKey);
      if (!rec) {
        rec = {
          states: [],
          refs: [],
          callbacks: [],
          memos: [],
          effects: [],
          layoutEffects: [],
          id: `:c${nextId++}:`,
        };
        const ClassCtor = type as new (p: Record<string, unknown>) => React.Component<
          Record<string, unknown>,
          Record<string, unknown>
        >;
        const inst = new ClassCtor(props);
        inst.setState = (updater) => {
          const patch =
            typeof updater === 'function'
              ? (updater as (prev: Record<string, unknown>) => Record<string, unknown> | null)(inst.state)
              : updater;
          if (patch && typeof patch === 'object') {
            inst.state = { ...inst.state, ...patch };
            scheduleFlush();
          }
        };
        rec.classInst = inst;
        records.set(compKey, rec);
      }
      const inst = rec.classInst!;
      (inst as { props: Record<string, unknown> }).props = props;
      try {
        const rendered = inst.render();
        return renderNode(rendered, compKey, pendingEffects);
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        if (typeof typeObj.getDerivedStateFromError === 'function') {
          inst.state = { ...inst.state, ...typeObj.getDerivedStateFromError(error) };
          inst.componentDidCatch?.(error, { componentStack: `    at ${compKey}` });
          return renderNode(inst.render(), compKey, pendingEffects);
        }
        throw error;
      }
    }

    if (typeof type === 'function') {
      const fn = type as (p: Record<string, unknown>) => React.ReactNode;
      const compKey = `${path}:${fn.name || 'Fn'}`;
      let rec = records.get(compKey);
      if (!rec) {
        rec = {
          states: [],
          refs: [],
          callbacks: [],
          memos: [],
          effects: [],
          layoutEffects: [],
          id: `:f${nextId++}:`,
        };
        records.set(compKey, rec);
      }
      let sIdx = 0;
      let rIdx = 0;
      let cIdx = 0;
      let mIdx = 0;
      let eIdx = 0;
      activeRuntime = {
        useState: <T,>(initial: T | (() => T)) => {
          const idx = sIdx++;
          if (!(idx in rec!.states)) {
            rec!.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
          }
          const setter = (next: T | ((prev: T) => T)) => {
            const resolved =
              typeof next === 'function' ? (next as (prev: T) => T)(rec!.states[idx] as T) : next;
            if (!Object.is(resolved, rec!.states[idx])) {
              rec!.states[idx] = resolved;
              scheduleFlush();
            }
          };
          return [rec!.states[idx] as T, setter];
        },
        useRef: <T,>(initial: T) => {
          const idx = rIdx++;
          if (!(idx in rec!.refs)) rec!.refs[idx] = { current: initial };
          return rec!.refs[idx] as { current: T };
        },
        useCallback: <T extends (...args: never[]) => unknown>(cb: T, deps: unknown[]) => {
          const idx = cIdx++;
          const prev = rec!.callbacks[idx];
          if (!prev || !depsEqual(prev.deps, deps)) rec!.callbacks[idx] = { fn: cb, deps };
          return rec!.callbacks[idx]!.fn as T;
        },
        useMemo: <T,>(calc: () => T, deps: unknown[]) => {
          const idx = mIdx++;
          const prev = rec!.memos[idx];
          if (!prev || !depsEqual(prev.deps, deps)) rec!.memos[idx] = { value: calc(), deps };
          return rec!.memos[idx]!.value as T;
        },
        useEffect: (run, deps) => {
          const idx = eIdx++;
          const prev = rec!.effects[idx];
          if (!prev || !depsEqual(prev.deps, deps)) {
            pendingEffects.push({ rec: rec!, idx, deps, run });
          }
        },
        useLayoutEffect: (run, deps) => {
          const idx = eIdx++;
          const prev = rec!.effects[idx];
          if (!prev || !depsEqual(prev.deps, deps)) {
            pendingEffects.push({ rec: rec!, idx, deps, run });
          }
        },
        useId: () => rec!.id,
        useContext: <T,>(ctx: ReactModule.Context<T>) =>
          (ctx as unknown as { _currentValue: T })._currentValue,
      };
      const out = fn(props);
      return renderNode(out, compKey, pendingEffects);
    }

    return node;
  };

  const flush = () => {
    flushing = true;
    let guard = 0;
    try {
      do {
        dirty = false;
        const pendingEffects: Array<{ rec: TreeCompRec; idx: number; deps?: unknown[]; run: () => (() => void) | undefined }> = [];
        tree = renderNode(currentEl, 'root', pendingEffects);
        for (const item of pendingEffects) {
          item.rec.effects[item.idx]?.cleanup?.();
          const entry: { deps?: unknown[]; cleanup?: () => void } = { deps: item.deps };
          item.rec.effects[item.idx] = entry;
          entry.cleanup = item.run();
        }
        if (++guard > 30) throw new Error('Boundary tree flush loop overflow');
      } while (dirty);
    } finally {
      flushing = false;
    }
  };

  flush();

  return {
    get tree() {
      return tree;
    },
    update(next: React.ReactElement) {
      currentEl = next;
      dirty = true;
      flush();
    },
    flush,
    unmount() {
      for (const rec of records.values()) {
        for (const eff of rec.effects) eff?.cleanup?.();
      }
      records.clear();
      activeRuntime = null;
    },
  };
}

let cleanupMount: (() => void) | null = null;
const origWindow = (globalThis as { window?: unknown }).window;

afterEach(() => {
  cleanupMount?.();
  cleanupMount = null;
  activeRuntime = null;
  (globalThis as { window?: unknown }).window = origWindow;
  setActiveLocale('zh-CN');
});

it('硬件体检默认静音中英文缺值并热切标签，外部插件沿用原内容', async () => {
  const snapshot = {
    sections: [
      { id: 'cpu', title: '处理器', items: [
        { key: '型号', value: '真实处理器名称' },
        { key: '逻辑处理器', value: 0 },
      ] },
      { id: 'physical-0', title: '硬盘 1', items: [
        { key: '温度', value: ' 未公开此项 ' },
        { key: '剩余寿命', value: 'Not disclosed' },
        { key: '来源', value: '未公开此项（需管理员权限读取完整 SMART 温度/损耗计数）' },
      ] },
      { id: 'volume-0', title: 'F:', items: [{ key: '未知自定义字段', value: '原始内容' }] },
    ],
  };
  const invokePlugin = vi.fn().mockResolvedValue(snapshot);
  (globalThis as { window?: unknown }).window = { jiushililu: { invokePlugin } };
  const installedPlugin = (id: string, title: string): PluginSummary => ({
    manifest: {
      id, name: title, description: title, version: '1.0.0', kind: 'capability', entry: 'index.mjs',
      uiSlots: [{
        id: HARDWARE_DIAGNOSTICS_SLOT_ID, title, slot: 'workbench.tab',
        uiKind: 'key-value-panel', invokeMethod: 'inspect',
      }],
    },
    dir: `/plugins/${id}`, scope: 'global', enabled: true, loadError: null, trustState: 'trusted',
  });
  const hardware = installedPlugin(HARDWARE_DIAGNOSTICS_PLUGIN_ID, '硬件体检');
  const external = installedPlugin('external-inspect', '外部插件');
  const mounted = mountBoundaryTree(<PluginSlotRenderer plugins={[hardware, external]} slot="workbench.tab" />);
  cleanupMount = mounted.unmount;
  await vi.waitFor(() => {
    expect(findEls(mounted.tree, (el) => el.type === 'dd')).toHaveLength(12);
  });
  expect(invokePlugin.mock.calls).toEqual([
    [{ pluginId: HARDWARE_DIAGNOSTICS_PLUGIN_ID, method: 'inspect' }],
    [{ pluginId: 'external-inspect', method: 'inspect' }],
  ]);
  expect(findEls(mounted.tree, (el) => el.type === 'h2').map(nodeText)).toEqual(['硬件体检', '外部插件']);
  expect(findEls(mounted.tree, (el) => el.type === 'dd').slice(0, 6).map(nodeText)).toEqual([
    '真实处理器名称', '0', '—', '—', snapshot.sections[1]!.items[2]!.value, '原始内容',
  ]);

  setActiveLocale('en-US');
  expect(findEls(mounted.tree, (el) => el.type === 'h2').map(nodeText)).toEqual(['Hardware Diagnostics', '外部插件']);
  expect(findEls(mounted.tree, (el) => el.type === 'h3').map(nodeText)).toEqual([
    'Processor', 'Drive 1', 'F:', '处理器', '硬盘 1', 'F:',
  ]);
  expect(findEls(mounted.tree, (el) => el.type === 'dt').map(nodeText)).toEqual([
    'Model', 'Logical processors', 'Temperature', 'Remaining life', 'Source', '未知自定义字段',
    '型号', '逻辑处理器', '温度', '剩余寿命', '来源', '未知自定义字段',
  ]);
  const cells = findEls(mounted.tree, (el) => el.type === 'dd');
  expect(cells.map(nodeText)).toEqual([
    '真实处理器名称', '0', '—', '—',
    'Not disclosed (administrator access is required to read full SMART temperature and wear counters)', '原始内容',
    '真实处理器名称', '0', ' 未公开此项 ', 'Not disclosed', snapshot.sections[1]!.items[2]!.value, '原始内容',
  ]);
  expect(cells.slice(2, 4).map((cell) => cell.props.className)).toEqual([
    expect.stringContaining('text-[var(--text-muted)]'), expect.stringContaining('text-[var(--text-muted)]'),
  ]);
  expect(invokePlugin).toHaveBeenCalledTimes(2);
});

describe('Plan 18 U01 & U09/U10 行为闭环: ErrorBoundary 交互脱敏、异常隔离与 PickerGridBody 分页搜索', () => {
  it('redactDiagnosticText 保留已有 <USER_HOME> 占位并剥离 Bearer/Basic/github_pat/dsn 凭据', () => {
    const raw = [
      'already=<USER_HOME>/Projects/app.ts',
      'auth=Bearer tok_live_123456',
      'basic=Basic dXNlcjpwYXNz',
      'pat=github_pat_11ABCDEFGH1234567890',
      'dsn=postgres://svc:pw999@db.local:5432/prod',
    ].join('\n');

    const safe = redactDiagnosticText(raw);
    expect(safe).toContain('already=<USER_HOME>/Projects/app.ts');
    expect(safe).not.toContain('tok_live_123456');
    expect(safe).not.toContain('dXNlcjpwYXNz');
    expect(safe).not.toContain('github_pat_11ABCDEFGH1234567890');
    expect(safe).not.toContain('pw999');
  });

  it('ErrorBoundary componentDidCatch、点击交给 AI 排查脱敏回调与重试恢复正常工作', () => {
    const consoleErrSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const onError = vi.fn();
    const onAskAi = vi.fn();

    let shouldThrow = true;
    const BuggyChild: React.FC = () => {
      if (shouldThrow) {
        throw new Error(
          '崩溃于 https://u:pw@api.example.com/v1?token=sec_99 F:\\secret\\crash.ts <USER_HOME>/ok.ts',
        );
      }
      return <div>恢复正常视图</div>;
    };

    try {
      const mounted = mountBoundaryTree(
        <ErrorBoundary
          region="插件 F:\secret\panel.tsx"
          onError={onError}
          onAskAi={onAskAi}
        >
          <BuggyChild />
        </ErrorBoundary>,
      );
      cleanupMount = () => mounted.unmount();

      expect(onError).toHaveBeenCalledTimes(1);
      expect(consoleErrSpy).toHaveBeenCalledTimes(1);
      const loggedStr = consoleErrSpy.mock.calls[0]!.join(' ');
      expect(loggedStr).not.toContain(':pw@');
      expect(loggedStr).not.toContain('sec_99');
      expect(loggedStr).not.toContain('F:\\secret');
      expect(loggedStr).toContain('<USER_HOME>/ok.ts');

      const askBtn = findEls(
        mounted.tree,
        (el) => el.type === Button && nodeText(el).includes('交给 AI 排查'),
      )[0];
      expect(askBtn).toBeDefined();
      (askBtn!.props.onClick as () => void)();

      expect(onAskAi).toHaveBeenCalledTimes(1);
      const diagnostics = onAskAi.mock.calls[0]![0] as string;
      expect(diagnostics).not.toContain(':pw@');
      expect(diagnostics).not.toContain('sec_99');
      expect(diagnostics).not.toContain('F:\\secret');
      expect(diagnostics).toContain('<USER_HOME>/ok.ts');
      expect(diagnostics).toContain('https://u:[REDACTED]@api.example.com/v1');
      expect(nodeText(mounted.tree)).toContain('已填入输入台（未发送）');

      shouldThrow = false;
      const retryBtn = findEls(
        mounted.tree,
        (el) => el.type === Button && nodeText(el).includes('重试'),
      )[0];
      expect(retryBtn).toBeDefined();
      (retryBtn!.props.onClick as () => void)();
      expect(nodeText(mounted.tree)).toContain('恢复正常视图');
    } finally {
      consoleErrSpy.mockRestore();
    }
  });

  it('PluginSlotRenderer 为紧凑/非紧凑槽位各自套上 ErrorBoundary 隔离故障插件不影响兄弟插件', () => {
    const plugins: PluginSummary[] = [
      {
        manifest: {
          id: 'p1',
          name: '插件一',
          version: '1.0.0',
          kind: 'capability',
          description: 'toolbar',
          entry: 'index.mjs',
          uiSlots: [
            { slot: 'composer.toolbar', id: 'a1', title: '按钮一', uiKind: 'action' },
            { slot: 'composer.toolbar', id: 'a2', title: '按钮二', uiKind: 'action' },
          ],
        },
        dir: '/plugins/p1',
        enabled: true,
        loadError: null,
        trustState: 'trusted',
      },
    ];

    const compactRoot = PluginSlotRenderer({
      plugins,
      slot: 'composer.toolbar',
      onAskAi: vi.fn(),
    }) as React.ReactElement<{ children?: React.ReactNode }>;
    const compactChildren = React.Children.toArray(compactRoot.props.children) as Array<
      React.ReactElement<{ compact?: boolean }>
    >;
    expect(compactChildren).toHaveLength(2);
    expect(compactChildren.every((c) => c.type === ErrorBoundary && c.props.compact === true)).toBe(true);
  });

  it('PickerGridBody 支持 picker-grid-load-more 游标分页追加（去重）、防抖后端标签搜索与互斥插入', async () => {
    const timers = new Map<number, () => void>();
    let nextTimerId = 1;
    const invokePlugin = vi.fn(async ({ args }: { args?: { query?: string; cursor?: number } }) => {
      if (args?.query === '猫耳') {
        return {
          configured: true,
          hasMore: false,
          nextCursor: null,
          totalCount: 1,
          insertMode: 'markdown',
          items: [
            {
              id: 's_tag_27',
              label: '神秘贴纸27',
              insertMode: 'markdown',
              insertText: '![神秘贴纸27](jsll-sticker://pack/s_tag_27)',
              tags: ['猫耳'],
              aiTags: ['cat'],
              insertPayload: {
                type: 'markdown',
                text: '![神秘贴纸27](jsll-sticker://pack/s_tag_27)',
              },
            },
          ],
        };
      }
      if ((args?.cursor ?? 0) === 0) {
        return {
          configured: true,
          hasMore: true,
          nextCursor: 2,
          totalCount: 3,
          insertMode: 'attach',
          items: [
            {
              id: 's1',
              label: '开心',
              previewDataUrl: 'data:image/png;base64,AA==',
              filePath: 'F:/stickers/s1.png',
              tags: ['笑脸'],
            },
            {
              id: 's2',
              label: '抱拳',
              previewDataUrl: 'data:image/png;base64,BB==',
              filePath: 'F:/stickers/s2.png',
            },
          ],
        };
      }
      return {
        configured: true,
        hasMore: false,
        nextCursor: null,
        totalCount: 3,
        insertMode: 'attach',
        items: [
          {
            id: 's2',
            label: '抱拳',
            previewDataUrl: 'data:image/png;base64,BB==',
            filePath: 'F:/stickers/s2.png',
          },
          {
            id: 's3',
            label: '加油',
            previewDataUrl: 'data:image/png;base64,CC==',
            filePath: 'F:/stickers/s3.png',
            tags: ['鼓励'],
            aiTags: ['cheer'],
          },
        ],
      };
    });

    const windowEvents = new EventTarget();
    (globalThis as { window?: unknown }).window = {
      jiushililu: { invokePlugin },
      addEventListener: windowEvents.addEventListener.bind(windowEvents),
      removeEventListener: windowEvents.removeEventListener.bind(windowEvents),
      setTimeout: (fn: () => void) => {
        const id = nextTimerId++;
        timers.set(id, fn);
        return id;
      },
      clearTimeout: (id: number) => {
        timers.delete(id);
      },
    };

    const flushAll = async () => {
      for (let i = 0; i < 4; i += 1) {
        for (const [id, fn] of [...timers.entries()]) {
          timers.delete(id);
          fn();
        }
        await Promise.resolve();
        await Promise.resolve();
      }
    };

    const stickerPlugin: PluginSummary = {
      manifest: {
        id: 'sticker-pack',
        name: '表情包',
        version: '1.0.0',
        kind: 'bundle',
        description: '贴纸',
        uiSlots: [
          { slot: 'workbench.tab', id: 'pick-tab', title: '表情网格', uiKind: 'picker-grid', invokeMethod: 'listStickers' },
        ],
      },
      dir: '/plugins/sticker-pack',
      enabled: true,
      loadError: null,
      trustState: 'not-required',
    };

    const inserted: unknown[] = [];
    const mounted = mountBoundaryTree(
      <PluginSlotRenderer
        plugins={[stickerPlugin]}
        slot="workbench.tab"
        onComposerInsert={(payload) => inserted.push(payload)}
      />,
    );
    cleanupMount = () => mounted.unmount();

    await flushAll();
    expect(invokePlugin).toHaveBeenCalledWith({
      pluginId: 'sticker-pack',
      method: 'listStickers',
      args: { cursor: 0, pageSize: 24, limit: 24 },
    });
    expect(nodeText(mounted.tree)).toContain('开心');
    expect(nodeText(mounted.tree)).toContain('抱拳');

    const loadMoreBtn = findEls(
      mounted.tree,
      (el) => el.props['data-testid'] === 'picker-grid-load-more',
    )[0];
    expect(loadMoreBtn).toBeDefined();
    expect(nodeText(loadMoreBtn!)).toContain('加载更多（已显示 2 / 3）');

    // 点击加载更多：追加 s3 并对重复的 s2 去重
    (loadMoreBtn!.props.onClick as () => void)();
    await flushAll();
    expect(invokePlugin).toHaveBeenCalledWith({
      pluginId: 'sticker-pack',
      method: 'listStickers',
      args: { cursor: 2, pageSize: 24, limit: 24 },
    });
    expect(nodeText(mounted.tree)).toContain('加油');
    expect(findEls(mounted.tree, (el) => el.type === 'button' && el.props.title === '抱拳')).toHaveLength(1);
    expect(findEls(mounted.tree, (el) => el.props['data-testid'] === 'picker-grid-load-more')).toHaveLength(0);

    // 搜索仅存在于 tags 的关键词「猫耳」
    const searchInput = findEls(
      mounted.tree,
      (el) => el.type === 'input' && el.props.type === 'search',
    )[0]!;
    (searchInput.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: '猫耳' },
    });
    await flushAll();
    expect(invokePlugin).toHaveBeenLastCalledWith({
      pluginId: 'sticker-pack',
      method: 'listStickers',
      args: { query: '猫耳', cursor: 0, pageSize: 24, limit: 24 },
    });
    expect(nodeText(mounted.tree)).toContain('神秘贴纸27');

    // 点击搜索结果验证 markdown 互斥插入
    const itemBtn = findEls(
      mounted.tree,
      (el) => el.type === 'button' && el.props.title === '神秘贴纸27',
    )[0]!;
    (itemBtn.props.onClick as () => void)();
    expect(inserted).toEqual([
      { mode: 'text', text: '![神秘贴纸27](jsll-sticker://pack/s_tag_27)' },
    ]);
  });
});
