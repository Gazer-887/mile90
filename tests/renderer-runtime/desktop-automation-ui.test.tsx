import type * as ReactModule from 'react';
import { canContinueAfterVaultHandback } from '../../src/shared/vault';
import React from 'react';
import { renderToString } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DesktopAutomationBanner } from '../../src/renderer/src/components/desktop-automation/DesktopAutomationBanner';
import {
  DesktopAutomationPipViewer,
  projectHighlightToLetterboxedStage,
} from '../../src/renderer/src/components/desktop-automation/DesktopAutomationPipViewer';
import { DesktopAutomationSettingsPane } from '../../src/renderer/src/components/settings/sections/DesktopAutomationSettingsPane';
import { SettingsOverlay } from '../../src/renderer/src/components/settings/SettingsOverlay';
import { runHeadlessAppScenario } from './_helpers/headless-app-harness';
import { PaneSwitch } from '../../src/renderer/src/components/settings/PaneSwitch';
import {
  DEFAULT_DESKTOP_AUTOMATION_SETTINGS,
  DEFAULT_HOST_APP_SETTINGS,
  type AppSettings,
  type DesktopAutomationAllowedWindow,
  type DesktopAutomationRunState,
  type DesktopAutomationWindowInfo,
} from '../../src/shared/desktop';
import { buildAllowedWindowId, td } from '../../src/shared/i18n/desktop-automation.js';
import { setActiveLocale } from '../../src/shared/i18n/index.js';
import { createHookRuntime, setActiveHookRuntime } from './_helpers/headless-react-harness';

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof ReactModule>('react');
  const { createMockedReactModule } = await import('./_helpers/headless-react-harness');
  return createMockedReactModule(actual);
});

const CJK_RE = /[\u4e00-\u9fff]/;

function extractText(node: unknown): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractText).join(' ');
  if (React.isValidElement<Record<string, unknown>>(node)) {
    return extractText(node.props?.children);
  }
  return '';
}

function findNodeDeep(
  node: unknown,
  predicate: (el: ReactModule.ReactElement<Record<string, unknown>>) => boolean,
): ReactModule.ReactElement<Record<string, unknown>> | null {
  if (!node || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = findNodeDeep(item, predicate);
      if (hit) return hit;
    }
    return null;
  }
  if (React.isValidElement<Record<string, unknown>>(node)) {
    if (predicate(node)) return node;
    return findNodeDeep(node.props?.children, predicate);
  }
  return null;
}

function findButtonByText(
  node: unknown,
  text: string,
): ReactModule.ReactElement<Record<string, unknown>> | null {
  return findNodeDeep(
    node,
    (el) => typeof el.props?.onClick === 'function' && extractText(el.props.children).includes(text),
  );
}

let activeCleanup: (() => void) | undefined;

afterEach(() => {
  try {
    activeCleanup?.();
  } finally {
    activeCleanup = undefined;
    setActiveHookRuntime(null);
    setActiveLocale('zh-CN');
    vi.unstubAllGlobals();
  }
});

describe('Desktop Automation 设置专页、运行条与 PiP 直播窗 UI（P4-A）', () => {
  it('DesktopAutomationSettingsPane 支持总开关、一键自检、窗口扫盘/授权/收回、黑名单与快捷键校验', async () => {
    setActiveLocale('zh-CN');
    const longTitle = `LongDoc_${'B'.repeat(210)}.txt`;
    const sampleWindows: DesktopAutomationWindowInfo[] = [
      {
        hwnd: '0x3001',
        pid: 6100,
        processName: 'notepad.exe',
        title: longTitle,
        bounds: { x: 0, y: 0, width: 800, height: 600 },
        isMinimized: false,
        allowed: false,
        blocked: false,
        blockReason: null,
      },
    ];

    const selfCheckMock = vi.fn(async () => ({
      available: true,
      engine: 'cua-driver' as const, runtimeVersion: 'cua-driver',
      executablePath: 'C:/app/cua-driver.exe',
      pid: 4242,
    }));
    const listWindowsMock = vi.fn(async () => sampleWindows);
    let hostGrants: DesktopAutomationAllowedWindow[] = [];
    let allowGrantWrite = true;
    let hotkeyOccupied = false;
    const authorizeWindowMock = vi.fn(
      async (input: { processName: string; title: string; scope: 'session' | 'persistent' }) => {
        if (!allowGrantWrite) {
          return { ok: false, allowedWindows: hostGrants, error: td('saveFailed') };
        }
        const entry: DesktopAutomationAllowedWindow = {
          id: buildAllowedWindowId(input.processName, input.title),
          processName: input.processName,
          title: input.title,
          scope: input.scope,
          grantedAt: '2026-12-07T00:00:00.000Z',
        };
        hostGrants = [entry];
        return { ok: true, allowedWindows: hostGrants };
      },
    );
    const revokeWindowMock = vi.fn(async (id: string) => {
      hostGrants = hostGrants.filter((item) => item.id !== id && item.processName !== id);
      return { ok: true, allowedWindows: hostGrants };
    });
    const testHotkeyMock = vi.fn(async (hotkey: string) =>
      hotkeyOccupied
        ? { ok: false, normalized: hotkey, error: td('hotkeyOccupied', { hotkey }) }
        : { ok: true, normalized: hotkey },
    );

    vi.stubGlobal('window', {
      jiushililu: {
        desktopAutomationSelfCheck: selfCheckMock,
        desktopAutomationListWindows: listWindowsMock,
        desktopAutomationAuthorizeWindow: authorizeWindowMock,
        desktopAutomationRevokeWindow: revokeWindowMock,
        desktopAutomationTestHotkey: testHotkeyMock,
        desktopAutomationGetStatus: async () => ({
          active: false,
          paused: false,
          targetHwnd: null,
          targetTitle: null,
          processName: null,
          currentAction: null,
          hotkey: 'CommandOrControl+Alt+X',
          authorizedWindows: hostGrants,
          updatedAt: '2026-12-07T00:00:00.000Z',
        }),
      },
    });

    let currentSettings: AppSettings = {
      ...DEFAULT_HOST_APP_SETTINGS,
      desktopAutomation: { ...DEFAULT_DESKTOP_AUTOMATION_SETTINGS },
    };

    const hook = createHookRuntime();
    activeCleanup = hook.cleanupEffects;
    setActiveHookRuntime(hook.runtime);

    const onUpdateSettings = vi.fn(async (updater: (cur: AppSettings) => AppSettings) => {
      currentSettings = updater(currentSettings);
      return true;
    });

    const renderPane = () => {
      hook.beginRender();
      const el = DesktopAutomationSettingsPane({
        settings: currentSettings,
        onUpdateSettings,
      });
      hook.flushEffects();
      return el;
    };

    const flushAsync = () => new Promise((resolve) => setTimeout(resolve, 0));

    renderPane();
    await flushAsync();
    let tree = renderPane();
    expect(selfCheckMock).toHaveBeenCalled();

    // 1. Toggle master switch
    const masterSwitch = findNodeDeep(
      tree,
      (el) => el.type === PaneSwitch && el.props?.label === td('masterToggleLabel'),
    );
    expect(masterSwitch).not.toBeNull();
    (masterSwitch!.props.onToggle as () => void)();
    await flushAsync();
    expect(currentSettings.desktopAutomation?.enabled).toBe(true);
    tree = renderPane();

    // 2. Manual self-check button
    const selfCheckBtn = findButtonByText(tree, td('bridgeSelfCheckButton'));
    expect(selfCheckBtn).not.toBeNull();
    (selfCheckBtn!.props.onClick as () => void)();
    await flushAsync();
    tree = renderPane();
    expect(extractText(tree)).toContain('4242');
    expect(extractText(tree)).toContain('cua-driver');
    expect(extractText(tree)).not.toMatch(/UIA 常驻桥|\.NET 4\.8/);

    // 3. Scan visible windows -> Host failure must NOT show success -> Grant persistent -> Revoke
    const scanBtn = findButtonByText(tree, td('allowlistRefreshButton'));
    expect(scanBtn).not.toBeNull();
    (scanBtn!.props.onClick as () => void)();
    await flushAsync();
    tree = renderPane();
    expect(listWindowsMock).toHaveBeenCalledTimes(1);
    expect(extractText(tree)).toContain('notepad.exe');

    allowGrantWrite = false;
    const persistentBtnFail = findButtonByText(tree, td('allowlistGrantPersistent'));
    (persistentBtnFail!.props.onClick as () => void)();
    await flushAsync();
    tree = renderPane();
    expect(extractText(tree)).toContain(td('saveFailed'));
    expect(extractText(tree)).not.toContain(td('allowlistGrantOk', { title: longTitle }));

    allowGrantWrite = true;
    const persistentBtn = findButtonByText(tree, td('allowlistGrantPersistent'));
    expect(persistentBtn).not.toBeNull();
    (persistentBtn!.props.onClick as () => void)();
    await flushAsync();
    expect(authorizeWindowMock).toHaveBeenCalledWith({
      processName: 'notepad.exe',
      title: longTitle,
      scope: 'persistent',
      hwnd: '0x3001',
      pid: 6100,
    });
    expect(hostGrants).toHaveLength(1);
    expect(hostGrants[0]!.id.length).toBeLessThanOrEqual(128);
    tree = renderPane();
    expect(extractText(tree)).toContain(td('allowlistGrantOk', { title: longTitle }));

    const revokeBtn = findButtonByText(tree, td('allowlistRevoke'));
    expect(revokeBtn).not.toBeNull();
    (revokeBtn!.props.onClick as () => void)();
    await flushAsync();
    expect(revokeWindowMock).toHaveBeenCalledWith(buildAllowedWindowId('notepad.exe', longTitle));
    expect(hostGrants).toHaveLength(0);
    tree = renderPane();

    // 4. Add & remove custom blocked app
    const customInput = findNodeDeep(
      tree,
      (el) => el.type === 'input' && el.props?.id === 'desktop-automation-custom-block-input',
    );
    expect(customInput).not.toBeNull();
    (customInput!.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: 'Slack.exe' },
    });
    tree = renderPane();
    const addBtn = findButtonByText(tree, td('customBlockedAdd'));
    (addBtn!.props.onClick as () => void)();
    await flushAsync();
    expect(currentSettings.desktopAutomation?.customBlockedApps).toContain('slack.exe');
    tree = renderPane();
    const removeBtn = findNodeDeep(
      tree,
      (el) => el.type === 'button' && el.props?.['aria-label'] === td('customBlockedRemove', { app: 'slack.exe' }),
    );
    expect(removeBtn).not.toBeNull();
    (removeBtn!.props.onClick as () => void)();
    await flushAsync();
    expect(currentSettings.desktopAutomation?.customBlockedApps).not.toContain('slack.exe');
    tree = renderPane();

    // 5. Reject bare Esc hotkey, reject occupied hotkey on probe, and apply valid combination
    const hotkeyInput = findNodeDeep(
      tree,
      (el) => el.type === 'input' && el.props?.id === 'desktop-automation-hotkey-input',
    );
    expect(hotkeyInput).not.toBeNull();
    (hotkeyInput!.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: 'Esc' },
    });
    tree = renderPane();
    const updatesBeforeInvalid = onUpdateSettings.mock.calls.length;
    const applyBtnInvalid = findButtonByText(tree, td('hotkeyApply'));
    (applyBtnInvalid!.props.onClick as () => void)();
    await flushAsync();
    expect(onUpdateSettings.mock.calls.length).toBe(updatesBeforeInvalid);
    tree = renderPane();
    expect(extractText(tree)).toContain(td('hotkeyInvalid'));

    hotkeyOccupied = true;
    const hotkeyInputBusy = findNodeDeep(
      tree,
      (el) => el.type === 'input' && el.props?.id === 'desktop-automation-hotkey-input',
    );
    (hotkeyInputBusy!.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: 'CommandOrControl+Shift+X' },
    });
    tree = renderPane();
    (findButtonByText(tree, td('hotkeyApply'))!.props.onClick as () => void)();
    await flushAsync();
    expect(onUpdateSettings.mock.calls.length).toBe(updatesBeforeInvalid);
    tree = renderPane();
    expect(extractText(tree)).toContain(td('hotkeyOccupied', { hotkey: 'CommandOrControl+Shift+X' }));

    hotkeyOccupied = false;
    const hotkeyInput2 = findNodeDeep(
      tree,
      (el) => el.type === 'input' && el.props?.id === 'desktop-automation-hotkey-input',
    );
    (hotkeyInput2!.props.onChange as (e: { target: { value: string } }) => void)({
      target: { value: 'CommandOrControl+Shift+X' },
    });
    tree = renderPane();
    const applyBtnValid = findButtonByText(tree, td('hotkeyApply'));
    (applyBtnValid!.props.onClick as () => void)();
    await flushAsync();
    expect(currentSettings.desktopAutomation?.emergencyHotkey).toBe('CommandOrControl+Shift+X');
  });

  it('PiP 对非 16:9 画面按实际留边投影高亮框并渲染实测 fps 与拆分卡片', () => {
    setActiveLocale('zh-CN');
    const projected4by3 = projectHighlightToLetterboxedStage(
      { x: 0, y: 0, width: 100, height: 100 },
      { width: 800, height: 600 },
    );
    expect(projected4by3.left).toBe(12.5);
    expect(projected4by3.width).toBe(75);
    expect(projected4by3.top).toBe(0);
    expect(projected4by3.height).toBe(100);

    const pip43Html = renderToString(
      <DesktopAutomationPipViewer
        state={{
          active: true,
          paused: false,
          targetHwnd: '0x7001',
          targetTitle: 'Paint',
          processName: 'mspaint.exe',
          currentAction: 'inspect',
          hotkey: 'CommandOrControl+Alt+X',
          frameDataUrl: 'data:image/png;base64,AA==',
          frameSize: { width: 800, height: 600 },
          observedFps: 8,
          highlightBounds: { x: 0, y: 0, width: 100, height: 100 },
          updatedAt: '2026-12-07T00:00:00.000Z',
        }}
        enabled
        pipAutoOpen
        highlightControls
        pipFps={15}
        onTakeover={() => {}}
        onHandback={() => {}}
        onEmergencyStop={() => {}}
      />,
    );
    expect(pip43Html).toContain('left:12.5%');
    expect(pip43Html).toContain('width:75%');
    expect(pip43Html).toContain('8/15 fps');

    const settingsHtml = renderToString(
      <DesktopAutomationSettingsPane settings={DEFAULT_HOST_APP_SETTINGS} onUpdateSettings={async () => true} />,
    );
    expect((settingsHtml.match(/<section/g) ?? []).length).toBeGreaterThanOrEqual(6);
  });

  it('DesktopAutomationBanner 与 DesktopAutomationPipViewer 支持运行态高亮、接管/交还、聚焦 Esc 急停', () => {
    setActiveLocale('zh-CN');
    const idleState: DesktopAutomationRunState = {
      active: false,
      paused: false,
      targetHwnd: null,
      targetTitle: null,
      processName: null,
      currentAction: null,
      hotkey: 'CommandOrControl+Alt+X',
      nonUiaNeedTakeover: false,
      frameDataUrl: null,
      highlightBounds: null,
      updatedAt: '2026-12-07T00:00:00.000Z',
    };

    expect(
      renderToString(
        <DesktopAutomationBanner
          state={idleState}
          onTakeover={() => {}}
          onHandback={() => {}}
          onEmergencyStop={() => {}}
        />,
      ),
    ).toBe('');
    expect(
      renderToString(
        <DesktopAutomationPipViewer
          state={idleState}
          enabled
          pipAutoOpen
          highlightControls
          pipFps={10}
          onTakeover={() => {}}
          onHandback={() => {}}
          onEmergencyStop={() => {}}
        />,
      ),
    ).toBe('');

    const activeState: DesktopAutomationRunState = {
      active: true,
      paused: false,
      targetHwnd: '0x5001',
      targetTitle: 'Calculator',
      processName: 'calc.exe',
      currentAction: 'invoke',
      hotkey: 'CommandOrControl+Alt+X',
      nonUiaNeedTakeover: false,
      frameDataUrl: 'data:image/png;base64,AA==',
      highlightBounds: { x: 15, y: 25, width: 35, height: 12 },
      updatedAt: '2026-12-07T00:00:00.000Z',
    };

    const onTakeover = vi.fn();
    const onHandback = vi.fn();
    const onStop = vi.fn();

    const bannerHtml = renderToString(
      <DesktopAutomationBanner
        state={activeState}
        onTakeover={onTakeover}
        onHandback={onHandback}
        onEmergencyStop={onStop}
      />,
    );
    expect(bannerHtml).toContain('Calculator');
    expect(bannerHtml).not.toContain('CommandOrControl');
    expect(bannerHtml).toContain('Ctrl+Alt+X');

    const pipHtml = renderToString(
      <DesktopAutomationPipViewer
        state={activeState}
        enabled
        pipAutoOpen
        highlightControls
        pipFps={15}
        onTakeover={onTakeover}
        onHandback={onHandback}
        onEmergencyStop={onStop}
      />,
    );
    expect(pipHtml).toContain('15 fps');
    expect(pipHtml).toContain('data:image/png;base64,AA==');
    expect(pipHtml).toContain('left:15%;top:25%;width:35%;height:12%');

    // Interactive focused Esc & button clicks
    const hook = createHookRuntime();
    activeCleanup = hook.cleanupEffects;
    setActiveHookRuntime(hook.runtime);
    hook.beginRender();
    const bannerEl = DesktopAutomationBanner({
      state: activeState,
      onTakeover,
      onHandback,
      onEmergencyStop: onStop,
    }) as ReactModule.ReactElement<Record<string, unknown>>;
    const prevent = vi.fn();
    const stopProp = vi.fn();
    (bannerEl.props.onKeyDown as (e: unknown) => void)({
      key: 'Escape',
      preventDefault: prevent,
      stopPropagation: stopProp,
    });
    expect(prevent).toHaveBeenCalledTimes(1);
    expect(stopProp).toHaveBeenCalledTimes(1);
    expect(onStop).toHaveBeenCalledTimes(1);

    hook.beginRender();
    const pipEl = DesktopAutomationPipViewer({
      state: { ...activeState, active: false, paused: true, nonUiaNeedTakeover: true },
      enabled: true,
      pipAutoOpen: true,
      highlightControls: true,
      pipFps: 10,
      onTakeover,
      onHandback,
      onEmergencyStop: onStop,
    }) as ReactModule.ReactElement<Record<string, unknown>>;
    const pipPrevent = vi.fn();
    const pipStopProp = vi.fn();
    (pipEl.props.onKeyDown as (e: unknown) => void)({
      key: 'Escape',
      preventDefault: pipPrevent,
      stopPropagation: pipStopProp,
    });
    expect(pipPrevent).toHaveBeenCalledTimes(1);
    expect(onStop).toHaveBeenCalledTimes(2);

    const handbackBtn = findButtonByText(pipEl, td('btnHandbackContinue'));
    expect(handbackBtn).not.toBeNull();
    (handbackBtn!.props.onClick as () => void)();
    expect(onHandback).toHaveBeenCalledWith(true);
    const toggle = vi.fn();
    for (const mode of ['banner', 'inline', 'detached'] as const) {
      const render = (state: DesktopAutomationRunState) => {
        hook.beginRender();
        const props = { state, onTakeover, onHandback, onEmergencyStop: onStop };
        return mode === 'banner' ? DesktopAutomationBanner(props) : DesktopAutomationPipViewer({
          ...props, mode, enabled: true, pipAutoOpen: mode === 'inline', pipFps: 10,
          highlightControls: true, onToggleDetached: toggle,
        });
      };
      const running = render(activeState);
      const takeover = findButtonByText(running, td('btnTakeover'))!;
      expect(takeover.props.leftIcon).toBeTruthy();
      expect(takeover.props.children).toBe(td('btnTakeover'));
      expect(findButtonByText(running, td('btnEmergencyStop'))?.props.variant).toBe('ghost-danger');
      if (mode !== 'banner') {
        const title = td(mode === 'inline' ? 'pipDetachTitle' : 'pipDockTitle');
        const button = findNodeDeep(running, el => el.props['aria-label'] === title)!;
        (button.props.onClick as () => void)();
        expect(toggle).toHaveBeenLastCalledWith(mode === 'inline');
        if (mode === 'inline') expect(render({ ...activeState, pipDetached: true })).toBeNull();
      }
      const paused = { ...activeState, active: false, paused: true, pipDetached: mode === 'detached' };
      const controls = render({ ...paused, pausedReason: 'takeover' });
      for (const resume of [true, false]) {
        const button = findButtonByText(controls, td(resume ? 'btnHandbackContinue' : 'btnHandbackOnly'))!;
        expect(button.props.variant).toBe(resume ? 'primary' : 'secondary');
        expect(button.props.leftIcon).toBeTruthy();
        (button.props.onClick as () => void)();
        expect(onHandback).toHaveBeenLastCalledWith(resume);
      }
      const stopped = render({ ...paused, pausedReason: 'emergency_stop' });
      expect(extractText(stopped)).toContain(td('bannerEmergencyStopped', { target: 'Calculator' }));
      expect(findButtonByText(stopped, td('btnHandbackContinue'))).toBeNull();
      expect(findButtonByText(stopped, td('btnEmergencyStop'))).toBeNull();
      const clear = findButtonByText(stopped, td('btnClearEmergencyStop'))!;
      (clear.props.onClick as () => void)();
      expect(onHandback).toHaveBeenLastCalledWith(false);
    }
    expect(onHandback).toHaveBeenCalledTimes(10);
    setActiveHookRuntime(null);
  });

  it('SettingsOverlay initialSection="agents-desktop" 挂载 DesktopAutomationSettingsPane，且 en-US 全界面 0 CJK', () => {
    setActiveLocale('en-US');
    const hook = createHookRuntime();
    activeCleanup = hook.cleanupEffects;
    setActiveHookRuntime(hook.runtime);

    vi.stubGlobal('window', {
      innerWidth: 1280,
      innerHeight: 800,
      matchMedia: () => ({
        matches: false,
        addEventListener: () => {},
        removeEventListener: () => {},
      }),
      addEventListener: () => {},
      removeEventListener: () => {},
      setTimeout: () => 0,
    });
    vi.stubGlobal('document', {
      querySelectorAll: () => [],
      activeElement: null,
    });

    hook.beginRender();
    const overlayTree = SettingsOverlay({
      open: true,
      initialSection: 'agents-desktop',
      settings: DEFAULT_HOST_APP_SETTINGS,
      onUpdateSettings: async () => true,
      providers: [],
      modelMetadata: [],
      appInfo: null,
      onRefreshProviders: async () => {},
      onRefreshModels: async () => {},
      onClose: () => {},
    });
    const mountedPane = findNodeDeep(overlayTree, (el) => el.type === DesktopAutomationSettingsPane);
    expect(mountedPane).not.toBeNull();

    setActiveHookRuntime(null);

    const activeState: DesktopAutomationRunState = {
      active: true,
      paused: false,
      targetHwnd: '0x6001',
      targetTitle: 'Terminal',
      processName: 'wt.exe',
      currentAction: 'invoke',
      hotkey: 'CommandOrControl+Alt+X',
      nonUiaNeedTakeover: false,
      frameDataUrl: 'data:image/png;base64,AA==',
      highlightBounds: { x: 10, y: 10, width: 20, height: 20 },
      updatedAt: '2026-12-07T00:00:00.000Z',
    };

    const settingsHtml = renderToString(
      <DesktopAutomationSettingsPane settings={DEFAULT_HOST_APP_SETTINGS} onUpdateSettings={async () => true} />,
    );
    const bannerHtml = renderToString(
      <DesktopAutomationBanner
        state={activeState}
        onTakeover={() => {}}
        onHandback={() => {}}
        onEmergencyStop={() => {}}
      />,
    );
    const pipHtml = renderToString(
      <DesktopAutomationPipViewer
        state={activeState}
        enabled
        pipAutoOpen
        highlightControls
        pipFps={10}
        onTakeover={() => {}}
        onHandback={() => {}}
        onEmergencyStop={() => {}}
      />,
    );

    expect(CJK_RE.test(settingsHtml)).toBe(false);
    expect(CJK_RE.test(bannerHtml)).toBe(false);
    expect(CJK_RE.test(pipHtml)).toBe(false);
    expect(settingsHtml).toContain('Desktop Automation');
    expect(bannerHtml).toContain('Emergency Stop');
    expect(pipHtml).toContain('Take over');
  });

  it('#05 + #06 (R3 闭环): 无 activeSessionId 禁授「仅本会话」，缺桥时拒绝非权威假授权并透传 activeSessionId', async () => {
    setActiveLocale('zh-CN');
    const sampleWin: DesktopAutomationWindowInfo = {
      hwnd: '0x7001',
      pid: 9100,
      processName: 'calc.exe',
      title: 'Calculator',
      className: 'ApplicationFrameWindow',
      bounds: { x: 0, y: 0, width: 400, height: 500 },
      isMinimized: false,
      allowed: false,
      blocked: false,
      blockReason: null,
    };

    const listWindows = vi.fn(async () => [sampleWin]);
    const authorizeWindow = vi.fn(async () => ({
      ok: true,
      allowedWindows: [
        {
          id: buildAllowedWindowId('calc.exe', 'Calculator'),
          processName: 'calc.exe',
          title: 'Calculator',
          className: 'ApplicationFrameWindow',
          scope: 'session' as const,
          grantedAt: '2026-12-07T00:00:00.000Z',
        },
      ],
    }));

    vi.stubGlobal('window', {
      jiushililu: {
        desktopAutomationSelfCheck: vi.fn(async () => ({ available: true, engine: 'cua-driver' as const, runtimeVersion: 'cua-driver', executablePath: 'x.exe' })),
        desktopAutomationListWindows: listWindows,
        desktopAutomationAuthorizeWindow: authorizeWindow,
        desktopAutomationGetStatus: async () => ({
          active: false,
          paused: false,
          targetHwnd: null,
          targetTitle: null,
          processName: null,
          currentAction: null,
          hotkey: 'CommandOrControl+Alt+X',
          authorizedWindows: [],
          updatedAt: '2026-12-07T00:00:00.000Z',
        }),
      },
    });

    const hook = createHookRuntime();
    activeCleanup = hook.cleanupEffects;
    setActiveHookRuntime(hook.runtime);
    const flushAsync = () => new Promise((resolve) => setTimeout(resolve, 0));

    const settingsEnabled: AppSettings = {
      ...DEFAULT_HOST_APP_SETTINGS,
      desktopAutomation: { ...DEFAULT_DESKTOP_AUTOMATION_SETTINGS, enabled: true },
    };

    // 1. activeSessionId = null -> 仅本会话按钮禁用，不会发请求
    const renderWithoutSession = () => {
      hook.beginRender();
      const el = DesktopAutomationSettingsPane({
        settings: settingsEnabled,
        activeSessionId: null,
        onUpdateSettings: async () => true,
      });
      hook.flushEffects();
      return el;
    };
    renderWithoutSession();
    await flushAsync();
    let tree = renderWithoutSession();
    (findButtonByText(tree, td('allowlistRefreshButton'))!.props.onClick as () => void)();
    await flushAsync();
    tree = renderWithoutSession();
    const disabledSessionBtn = findButtonByText(tree, td('allowlistGrantSession'));
    expect(disabledSessionBtn).not.toBeNull();
    expect(disabledSessionBtn!.props.disabled).toBe(true);
    expect(authorizeWindow).toHaveBeenCalledTimes(0);

    // 2. 带 activeSessionId='sess_ui_1' 授权「仅本会话」，传递 sessionId + hwnd + pid + className
    const renderWithSession = () => {
      hook.beginRender();
      const el = DesktopAutomationSettingsPane({
        settings: settingsEnabled,
        activeSessionId: 'sess_ui_1',
        onUpdateSettings: async () => true,
      });
      hook.flushEffects();
      return el;
    };
    tree = renderWithSession();
    const sessionBtn = findButtonByText(tree, td('allowlistGrantSession'));
    expect(sessionBtn!.props.disabled).toBeFalsy();
    (sessionBtn!.props.onClick as () => void)();
    await flushAsync();
    expect(authorizeWindow).toHaveBeenCalledWith({
      processName: 'calc.exe',
      title: 'Calculator',
      scope: 'session',
      sessionId: 'sess_ui_1',
      hwnd: '0x7001',
      pid: 9100,
      className: 'ApplicationFrameWindow',
    });

    // 3. 缺 desktopAutomationAuthorizeWindow 时 click 长期允许报错且不写本地 settings fallback
    const hook3 = createHookRuntime();
    activeCleanup = hook3.cleanupEffects;
    setActiveHookRuntime(hook3.runtime);
    const onUpdateSettings = vi.fn(async () => true);
    vi.stubGlobal('window', {
      jiushililu: {
        desktopAutomationListWindows: listWindows,
      },
    });
    const renderNoBridge = () => {
      hook3.beginRender();
      const el = DesktopAutomationSettingsPane({
        settings: settingsEnabled,
        activeSessionId: 'sess_ui_1',
        onUpdateSettings,
      });
      hook3.flushEffects();
      return el;
    };
    renderNoBridge();
    await flushAsync();
    tree = renderNoBridge();
    (findButtonByText(tree, td('allowlistRefreshButton'))!.props.onClick as () => void)();
    await flushAsync();
    tree = renderNoBridge();
    const persistNoBridgeBtn = findButtonByText(tree, td('allowlistGrantPersistent'));
    expect(persistNoBridgeBtn).not.toBeNull();
    (persistNoBridgeBtn!.props.onClick as () => void)();
    await flushAsync();
    tree = renderNoBridge();
    expect(extractText(tree)).toContain(td('bridgeUnavailable'));
    expect(onUpdateSettings).toHaveBeenCalledTimes(0);
    hook.cleanupEffects();
  });
});

it('驱动身份变化后必须重新发起卸载二次确认', async () => {
  const managed = { state: 'ready_managed', source: 'managed', executablePath: 'managed.exe', version: '0.84.1',
    signatureValid: true, telemetryDisabled: true, error: null };
  let emit!: (value: { driverStatus: object }) => void;
  vi.stubGlobal('window', { jiushililu: {
    desktopAutomationGetDriverStatus: async () => managed,
    desktopAutomationInstallDriver: async () => managed,
    desktopAutomationCancelDriverInstall: async () => true,
    desktopAutomationUninstallDriver: async () => managed,
    onDesktopAutomationEvent: (fn: typeof emit) => { emit = fn; },
  } });
  const hook = createHookRuntime();
  activeCleanup = hook.cleanupEffects;
  setActiveHookRuntime(hook.runtime);
  const render = () => {
    hook.beginRender();
    const tree = DesktopAutomationSettingsPane({ settings: DEFAULT_HOST_APP_SETTINGS, onUpdateSettings: vi.fn() });
    hook.flushEffects();
    return tree;
  };
  render();
  await new Promise(resolve => setTimeout(resolve, 0));
  (findButtonByText(render(), td('driverRemove'))!.props.onClick as () => void)();
  expect(findButtonByText(render(), td('driverConfirm'))).not.toBeNull();
  emit({ driverStatus: { ...managed, state: 'ready_detected', source: 'external', executablePath: 'external.exe' } });
  render();
  emit({ driverStatus: managed });
  expect(findButtonByText(render(), td('driverConfirm'))).toBeNull();
  expect(findButtonByText(render(), td('driverRemove'))).not.toBeNull();
});

it('安装回执未返回前连击只发送一次安装请求', async () => {
  const missing = { state: 'missing', source: null, executablePath: null, version: null,
    signatureValid: null, telemetryDisabled: null, error: null };
  const managed = { ...missing, state: 'ready_managed', source: 'managed', executablePath: 'managed.exe' };
  let resolveInstall!: (value: typeof managed) => void;
  const install = vi.fn(() => new Promise<typeof managed>(resolve => { resolveInstall = resolve; }));
  vi.stubGlobal('window', { jiushililu: {
    desktopAutomationGetDriverStatus: async () => missing,
    desktopAutomationInstallDriver: install,
    desktopAutomationCancelDriverInstall: async () => true,
    desktopAutomationUninstallDriver: async () => missing,
    onDesktopAutomationEvent: () => () => {},
  } });
  const hook = createHookRuntime();
  activeCleanup = hook.cleanupEffects;
  setActiveHookRuntime(hook.runtime);
  const render = () => {
    hook.beginRender();
    const tree = DesktopAutomationSettingsPane({ settings: DEFAULT_HOST_APP_SETTINGS, onUpdateSettings: vi.fn() });
    hook.flushEffects();
    return tree;
  };
  render();
  await new Promise(resolve => setTimeout(resolve, 0));
  const button = findButtonByText(render(), td('driverInstall'))!;
  (button.props.onClick as () => void)();
  (button.props.onClick as () => void)();
  expect(install).toHaveBeenCalledTimes(1);
  resolveInstall(managed);
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(extractText(render())).toContain(td('ready_managed'));
});

it('外部安装隐藏卸载，托管安装需二次确认，安装中提供取消', async () => {
  const base = { state: 'ready_detected', source: 'external', executablePath: 'test.exe', version: '0.84.1',
    signatureValid: true, telemetryDisabled: true, error: null };
  const uninstall = vi.fn(async () => ({ ...base, source: null, state: 'missing' }));
  const cancel = vi.fn(async () => true);
  let emit!: (value: { driverStatus: object }) => void;
  vi.stubGlobal('window', { jiushililu: {
    desktopAutomationGetDriverStatus: async () => base,
    desktopAutomationInstallDriver: async () => base,
    desktopAutomationUninstallDriver: uninstall,
    desktopAutomationCancelDriverInstall: cancel,
    onDesktopAutomationEvent: (fn: typeof emit) => { emit = fn; },
  } });
  const hook = createHookRuntime();
  activeCleanup = hook.cleanupEffects;
  setActiveHookRuntime(hook.runtime);
  const render = () => {
    hook.beginRender();
    const tree = DesktopAutomationSettingsPane({ settings: DEFAULT_HOST_APP_SETTINGS, onUpdateSettings: vi.fn() });
    hook.flushEffects();
    return tree;
  };
  render();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(extractText(render())).toContain(td('ready_detected'));
  expect(findButtonByText(render(), td('driverRemove'))).toBeNull();
  const click = (label: string) => (findButtonByText(render(), label)!.props.onClick as () => void)();
  emit({ driverStatus: { ...base, state: 'ready_managed', source: 'managed' } });
  click(td('driverRemove'));
  expect(uninstall).not.toHaveBeenCalled();
  click(td('driverConfirm'));
  expect(uninstall).toHaveBeenCalledOnce();
  await new Promise(resolve => setTimeout(resolve, 0));
  emit({ driverStatus: { state: 'installing', progress: { percent: 30 } } });
  expect(extractText(render())).toContain('30%');
  click(td('driverCancel'));
  expect(cancel).toHaveBeenCalledOnce();
});

it('仅允许在原会话未归档、空闲且工作树可用时续接', () => {
  const current = { id: 's', kind: 'main', status: 'idle' };
  const guard = { activeSessionId: 's', sessionId: 's', current, running: false, worktreeCleaned: false };
  expect(canContinueAfterVaultHandback(guard)).toBe(true);
  for (const patch of [
    { activeSessionId: 'other' }, { current: { ...current, archivedAt: 'now' } },
    { running: true }, { worktreeCleaned: true }, { current: { ...current, status: 'waitingApproval' } },
  ]) expect(canContinueAfterVaultHandback({ ...guard, ...patch })).toBe(false);
});

it('App 续跑监听真挂载回归：最新会话守卫、token 去重与保留草稿', async () => {
  await runHeadlessAppScenario(async ({ loadFreshAppModules, makeSession, makeEmptyDetail, mountHeadlessApp }) => {
    setActiveLocale('zh-CN');
    const mods = await loadFreshAppModules();
    const sessionA = makeSession('sess-resume-a', '会话 A');
    const sessionB = makeSession('sess-resume-b', '会话 B');
    let patchA: Partial<typeof sessionA> = {};
    let listener: ((event: { token: string; sessionId: string; targetTitle: string | null; processName: string | null }) => void) | null = null;
    const send = vi.fn(async (_input: { sessionId: string; text: string; clearDraft?: boolean }) => ({ replayed: false }));
    const app = mountHeadlessApp(mods, {
      listSessions: async () => [sessionA, sessionB],
      getSession: async (id: string) => makeEmptyDetail(id === sessionA.id ? { ...sessionA, ...patchA } : sessionB),
      send,
      commandResolve: async () => ({ matched: false }),
      onDesktopAutomationHandbackContinue: (cb: typeof listener) => {
        listener = cb;
        return () => { listener = null; };
      },
    });
    window.setInterval = () => 1;
    window.clearInterval = () => undefined;
    const flush = async () => {
      await new Promise(resolve => setTimeout(resolve, 0));
      await app.drain();
    };
    const emit = async (token: string, sessionId: string) => {
      listener!({ token, sessionId, targetTitle: 'Notepad++', processName: 'notepad++.exe' });
      await flush();
    };
    await flush();
    app.triggerSelectSessionFromSidebar(sessionA.id);
    await flush();
    expect(listener).not.toBeNull();

    await emit('tok-1', sessionA.id);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]?.[0]).toMatchObject({ sessionId: sessionA.id, clearDraft: false });
    expect(send.mock.calls[0]?.[0].text).toContain('Notepad++');

    await emit('tok-1', sessionA.id);
    expect(send).toHaveBeenCalledTimes(1);

    await emit('tok-other', sessionB.id);
    expect(send).toHaveBeenCalledTimes(1);

    app.triggerSelectSessionFromSidebar(sessionB.id);
    await flush();
    await emit('tok-on-b-for-a', sessionA.id);
    expect(send).toHaveBeenCalledTimes(1);
    await emit('tok-on-b-for-b', sessionB.id);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]?.[0].sessionId).toBe(sessionB.id);

    app.triggerSelectSessionFromSidebar(sessionA.id);
    await flush();
    const guards: Array<Partial<typeof sessionA>> = [
      { status: 'running' },
      { status: 'waitingApproval' },
      { archivedAt: '2026-12-23T02:00:00.000Z' },
      { kind: 'side' },
    ];
    for (let i = 0; i < guards.length; i += 1) {
      patchA = guards[i]!;
      app.triggerSelectSessionFromSidebar(sessionB.id);
      await flush();
      app.triggerSelectSessionFromSidebar(sessionA.id);
      await flush();
      await emit(`tok-guard-${i}`, sessionA.id);
      expect(send, JSON.stringify(guards[i])).toHaveBeenCalledTimes(2);
    }

    patchA = {};
    app.triggerSelectSessionFromSidebar(sessionB.id);
    await flush();
    app.triggerSelectSessionFromSidebar(sessionA.id);
    await flush();
    await emit('tok-recovered', sessionA.id);
    expect(send).toHaveBeenCalledTimes(3);
    app.unmount();
    expect(listener).toBeNull();
  });
});
