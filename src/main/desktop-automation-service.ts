import { buildDesktopAppOrigin, isCanonicalDesktopAppOrigin, type DesktopVaultFillResult } from '../shared/vault.js';
import { randomUUID } from 'node:crypto';
import { CuaDriverBridge } from './cua-driver-bridge.js';
import { driverStatus, type CuaDriverManager } from './cua-driver-manager.js';
import type { DesktopAutomationDriverStatus, DesktopAutomationPausedReason } from '../shared/desktop.js';
import path from 'node:path';
import { approvalDenied, unsupported, validationError } from '../core/errors.js';
import { validateDesktopAction, type DesktopActWindowInput, type DesktopToolAction, type DesktopToolPorts } from '../core/tools/desktop-tools.js';
import type {
  DesktopAutomationAllowedWindow,
  DesktopAutomationHandbackContinueEvent,
  DesktopAutomationRunState,
  DesktopAutomationSelfCheckResult,
  DesktopAutomationSettings,
  DesktopAutomationWindowInfo,
} from '../shared/desktop.js';
import { DEFAULT_DESKTOP_AUTOMATION_SETTINGS } from '../shared/desktop.js';
import {
  buildAllowedWindowId,
  normalizeDesktopAppToken as normalizeAppToken,
  normalizeEmergencyHotkey,
  normalizeWindowProcessName,
  normalizeWindowTitle,
  td,
} from '../shared/i18n/desktop-automation.js';
import zhCommon from '../shared/i18n/locales/zh-CN/common.js';

export { normalizeEmergencyHotkey };

export interface DesktopAutomationBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DesktopAutomationTargetGuard {
  expectedPid: number;
  expectedProcessName: string;
  expectedTitle?: string;
  expectedClassName?: string;
  blockedPids: number[];
  blockedProcessNames: string[];
}

export interface DesktopAutomationNodeInfo {
  id: string;
  controlType: string;
  name: string;
  automationId: string;
  isPassword: boolean;
  isEnabled: boolean;
  supportedPatterns: string[];
  bounds: DesktopAutomationBounds;
}

export interface DesktopAutomationInspectResult {
  hwnd: string;
  hasUiaTree: boolean;
  nodes: DesktopAutomationNodeInfo[];
  windowBounds: DesktopAutomationBounds;
  frameDataUrl?: string | null;
  pausedForTakeover?: boolean;
  fallbackAction?: 'pause' | 'prompt';
  message?: string;
}

export interface DesktopAutomationActResult {
  ok: boolean;
  acted?: boolean;
  action: string;
  nodeId: string;
  bounds?: DesktopAutomationBounds;
  windowBounds?: DesktopAutomationBounds;
  frameDataUrl?: string | null;
  pausedForTakeover?: boolean;
  errorCode?: string;
  message?: string;
}

export interface DesktopAutomationBridgePort {
  fillSecret?(input: {
    hwnd: string; usernameNodeId?: string; passwordNodeId?: string; username?: string; password?: string;
    guard: DesktopAutomationTargetGuard; check?: () => void; onUsername?: () => void;
  }): Promise<void>;
  selfCheck(): Promise<{ available: boolean; runtimeVersion: string | null; pid?: number; error?: string | null }>;
  listWindows(): Promise<Array<Omit<DesktopAutomationWindowInfo, 'allowed' | 'blocked' | 'blockReason'>>>;
  inspectWindow(hwnd: string, guard?: DesktopAutomationTargetGuard): Promise<DesktopAutomationInspectResult>;
  captureWindow(
    hwnd: string,
    guard?: DesktopAutomationTargetGuard,
  ): Promise<{
    hwnd: string;
    frameDataUrl?: string | null;
    bounds?: DesktopAutomationBounds;
    frameWidth?: number;
    frameHeight?: number;
  }>;
  actWindow(input: DesktopActWindowInput & {
    deliveryMode?: 'background' | 'foreground';
    guard?: DesktopAutomationTargetGuard;
  }): Promise<{
    acted: boolean;
    action: string;
    nodeId: string;
    bounds?: DesktopAutomationBounds;
    windowBounds?: DesktopAutomationBounds;
    frameDataUrl?: string | null;
  }>;
  dispose(): void;
}

export interface GlobalShortcutRegistry {
  register(accelerator: string, callback: () => void): boolean;
  unregister(accelerator: string): void;
}

export interface WindowAuthorizationPrompt {
  hwnd: string;
  pid: number;
  processName: string;
  title: string;
  hotkey: string;
}

export interface ForegroundEscalationPrompt extends WindowAuthorizationPrompt {
  action: DesktopToolAction;
}

export interface DesktopAutomationServiceOptions {
  onVaultRevoked?: (hwnd?: string) => void;
  confirmForegroundEscalation?: (prompt: ForegroundEscalationPrompt) => Promise<'allow_once' | 'takeover' | 'deny'>;
  driverManager?: CuaDriverManager;
  createCuaBridge?: (executablePath: string) => DesktopAutomationBridgePort;
  bridge?: DesktopAutomationBridgePort;
  captureBridge?: DesktopAutomationBridgePort;
  globalShortcut?: GlobalShortcutRegistry | null;
  getOwnPids?: () => readonly number[];
  settingsProvider?: () => DesktopAutomationSettings;
  persistSettings?: (next: DesktopAutomationSettings) => void;
  confirmWindowAuthorization?: (prompt: WindowAuthorizationPrompt) => Promise<'session' | 'persistent' | 'deny'>;
  idleShutdownMs?: number;
}

interface SessionWindowGrant extends DesktopAutomationAllowedWindow {
  sessionId: string;
  boundHwnd?: string | null;
  boundPid?: number | null;
}

const MAX_ALLOWED_WINDOWS = 200;
const DEFAULT_SESSION_SCOPE = '__default__';

const HARD_BLOCKED_SYSTEM_AND_PASSWORD_APPS = [
  '1password',
  'bitwarden',
  'keepass',
  'keepassxc',
  'lastpass',
  'dashlane',
  'enpass',
  'roboform',
  'nordpass',
  'protonpass',
  'consent',
  'lsass',
  'winlogon',
  'credentialuibroker',
  'taskmgr',
  'mmc',
  'secedit',
  'regedit',
] as const;

const HARD_BLOCKED_APP_SET = new Set<string>(HARD_BLOCKED_SYSTEM_AND_PASSWORD_APPS);

export const DESKTOP_AUTOMATION_HARD_BLOCKED_APPS: readonly string[] = HARD_BLOCKED_SYSTEM_AND_PASSWORD_APPS;

function ownProcessNameTokens(): Set<string> {
  const exeBase = normalizeAppToken(path.basename(process.execPath));
  return new Set([exeBase, 'jiushililu', 'mile90', normalizeAppToken(zhCommon.brandName)].filter(Boolean));
}

function resolveSessionScope(sessionId?: string | null): string {
  const trimmed = typeof sessionId === 'string' ? sessionId.trim() : '';
  return trimmed || DEFAULT_SESSION_SCOPE;
}

export function normalizeHighlightBounds(
  controlBounds?: DesktopAutomationBounds | null,
  windowBounds?: DesktopAutomationBounds | null,
): DesktopAutomationBounds | null {
  if (!controlBounds || !windowBounds) return null;
  const { x: cx, y: cy, width: cw, height: ch } = controlBounds;
  const { x: wx, y: wy, width: ww, height: wh } = windowBounds;
  if (
    !Number.isFinite(cx) ||
    !Number.isFinite(cy) ||
    !Number.isFinite(cw) ||
    !Number.isFinite(ch) ||
    !Number.isFinite(wx) ||
    !Number.isFinite(wy) ||
    !Number.isFinite(ww) ||
    !Number.isFinite(wh) ||
    ww <= 0 ||
    wh <= 0 ||
    cw <= 0 ||
    ch <= 0
  ) {
    return null;
  }
  const rawX = ((cx - wx) / ww) * 100;
  const rawY = ((cy - wy) / wh) * 100;
  const rawW = (cw / ww) * 100;
  const rawH = (ch / wh) * 100;
  const x = Math.min(99, Math.max(0, Number(rawX.toFixed(2))));
  const y = Math.min(99, Math.max(0, Number(rawY.toFixed(2))));
  const width = Math.min(100 - x, Math.max(1, Number(rawW.toFixed(2))));
  const height = Math.min(100 - y, Math.max(1, Number(rawH.toFixed(2))));
  return { x, y, width, height };
}

export class BridgeProtocolError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'BridgeProtocolError';
  }
}

export class DesktopAutomationService {
  private currentBridge?: DesktopAutomationBridgePort;
  private readonly confirmForegroundEscalation?: DesktopAutomationServiceOptions['confirmForegroundEscalation'];

  private get bridge(): DesktopAutomationBridgePort {
    if (!this.currentBridge) throw unsupported(td('errorBridgeMissing'));
    return this.currentBridge;
  }

  private readonly manager?: CuaDriverManager;
  private readonly createCua: (file: string) => DesktopAutomationBridgePort;
  private readonly injected: boolean;
  private cuaPath?: string;
  private probe?: Promise<DesktopAutomationDriverStatus>;
  private operation?: AbortController;
  private installing = false;
  private captureBridge?: DesktopAutomationBridgePort;
  private readonly globalShortcut: GlobalShortcutRegistry | null;
  private readonly getOwnPids: () => readonly number[];
  private readonly settingsProvider?: () => DesktopAutomationSettings;
  private readonly persistSettings?: (next: DesktopAutomationSettings) => void;
  private readonly confirmWindowAuthorization?: (prompt: WindowAuthorizationPrompt) => Promise<'session' | 'persistent' | 'deny'>;

  private fallbackSettings: DesktopAutomationSettings;
  private readonly sessionGrantsBySession = new Map<string, Map<string, SessionWindowGrant>>();
  private readonly continueListeners = new Set<(event: DesktopAutomationHandbackContinueEvent) => void>();
  private readonly listeners = new Set<(state: DesktopAutomationRunState) => void>();
  private readonly passwordNodeIdsByHwnd = new Map<string, Set<string>>();
  private readonly nodeBoundsByHwnd = new Map<string, Map<string, DesktopAutomationBounds>>();
  private readonly nonUiaHwnds = new Set<string>();
  private readonly activeRuns = new Map<
    number,
    { hwnd: string; pid: number; processName: string; title: string; className?: string; sessionId: string | null }
  >();
  private registeredHotkey: string | null = null;
  private frameTimer: ReturnType<typeof setInterval> | null = null;
  private frameInFlight = false;
  private frameTimestamps: number[] = [];
  private consecutiveCaptureErrors = 0;
  private lastValidFrameAt = 0;
  private currentPipEpoch = 0;
  private inFlightAccessCount = 0;
  private runSequence = 0;
  private emergencyCancelledEpoch = 0;
  private controlGeneration = 0;
  private disposed = false;
  private state: DesktopAutomationRunState;

  private readonly onVaultRevoked?: DesktopAutomationServiceOptions['onVaultRevoked'];
  constructor(options: DesktopAutomationServiceOptions = {}) {
    this.onVaultRevoked = options.onVaultRevoked;
    this.confirmForegroundEscalation = options.confirmForegroundEscalation;
    this.currentBridge = options.bridge;
    this.captureBridge = options.captureBridge ?? options.bridge;
    this.injected = Boolean(options.bridge);
    this.manager = options.driverManager;
    this.createCua = options.createCuaBridge ?? (file => new CuaDriverBridge(file, options.idleShutdownMs));
    this.globalShortcut = options.globalShortcut ?? null;
    this.getOwnPids = options.getOwnPids ?? (() => [process.pid]);
    this.settingsProvider = options.settingsProvider;
    this.persistSettings = options.persistSettings;
    this.confirmWindowAuthorization = options.confirmWindowAuthorization;

    const initial = this.readStoredSettings();
    this.fallbackSettings = initial;
    this.state = {
      active: false,
      sessionId: null,
      pausedReason: null,
      pipDetached: false,
      paused: false,
      targetHwnd: null,
      targetTitle: null,
      processName: null,
      currentAction: null,
      hotkey: normalizeEmergencyHotkey(initial.emergencyHotkey) ?? DEFAULT_DESKTOP_AUTOMATION_SETTINGS.emergencyHotkey,
      nonUiaNeedTakeover: false,
      frameDataUrl: null,
      frameSize: null,
      observedFps: null,
      highlightBounds: null,
      authorizedWindows: this.listPersistentGrants(initial),
      updatedAt: new Date().toISOString(),
    };
  }

  private readStoredSettings(): DesktopAutomationSettings {
    const raw = this.settingsProvider?.() ?? this.fallbackSettings ?? DEFAULT_DESKTOP_AUTOMATION_SETTINGS;
    return {
      ...DEFAULT_DESKTOP_AUTOMATION_SETTINGS,
      ...raw,
      allowedWindows: [...(raw.allowedWindows ?? [])].map((entry) => ({
        ...entry,
        processName: normalizeWindowProcessName(entry.processName),
        title: normalizeWindowTitle(entry.title),
        id: buildAllowedWindowId(entry.processName, entry.title),
      })),
      customBlockedApps: [...(raw.customBlockedApps ?? [])],
      emergencyHotkey: normalizeEmergencyHotkey(raw.emergencyHotkey) ?? DEFAULT_DESKTOP_AUTOMATION_SETTINGS.emergencyHotkey,
    };
  }

  private listPersistentGrants(stored: DesktopAutomationSettings): DesktopAutomationAllowedWindow[] {
    return stored.allowedWindows.filter(
      (entry) =>
        entry.scope === 'persistent' &&
        !this.evaluateBlockReason({ pid: -1, processName: entry.processName }, stored.customBlockedApps),
    );
  }

  private listAllAuthorizedWindows(): DesktopAutomationAllowedWindow[] {
    const stored = this.readStoredSettings();
    const merged = new Map<string, DesktopAutomationAllowedWindow>();
    for (const grant of this.listPersistentGrants(stored)) {
      merged.set(grant.id, grant);
    }
    for (const scopeMap of this.sessionGrantsBySession.values()) {
      for (const grant of scopeMap.values()) {
        if (this.evaluateBlockReason({ pid: -1, processName: grant.processName }, stored.customBlockedApps)) continue;
        const clean: DesktopAutomationAllowedWindow = {
          id: grant.id,
          processName: grant.processName,
          title: grant.title,
          scope: grant.scope,
          grantedAt: grant.grantedAt,
        };
        merged.set(`${grant.sessionId}:${grant.id}`, clean);
      }
    }
    // Collapse identical window IDs for UI display while keeping all persistent/session entries visible
    const byId = new Map<string, DesktopAutomationAllowedWindow>();
    for (const entry of merged.values()) {
      if (!byId.has(entry.id) || entry.scope === 'persistent') {
        byId.set(entry.id, entry);
      }
    }
    return [...byId.values()].slice(0, 200);
  }

  private currentSettings(sessionId?: string | null): DesktopAutomationSettings {
    const stored = this.readStoredSettings();
    const merged = new Map<string, DesktopAutomationAllowedWindow>();
    for (const grant of this.listPersistentGrants(stored)) {
      merged.set(grant.id, grant);
    }
    const scopeKey = resolveSessionScope(sessionId);
    const scopeMap = this.sessionGrantsBySession.get(scopeKey);
    if (scopeMap) {
      for (const [id, grant] of scopeMap.entries()) {
        if (!this.evaluateBlockReason({ pid: -1, processName: grant.processName }, stored.customBlockedApps)) {
          merged.set(id, {
            id: grant.id,
            processName: grant.processName,
            title: grant.title,
            ...(grant.className ? { className: grant.className } : {}),
            scope: grant.scope,
            grantedAt: grant.grantedAt,
          });
        }
      }
    }
    return {
      ...stored,
      allowedWindows: [...merged.values()],
    };
  }

  private persistStoredSettings(next: DesktopAutomationSettings): void {
    const cleanPersistent: DesktopAutomationSettings = {
      enabled: Boolean(next.enabled),
      allowedWindows: next.allowedWindows
        .filter(
          (entry) => entry.scope === 'persistent' && !this.evaluateBlockReason({ pid: -1, processName: entry.processName }),
        )
        .map((entry) => ({
          ...entry,
          id: buildAllowedWindowId(entry.processName, entry.title),
          processName: normalizeWindowProcessName(entry.processName),
          title: normalizeWindowTitle(entry.title),
          ...(entry.className ? { className: entry.className.trim() } : {}),
        }))
        .slice(-MAX_ALLOWED_WINDOWS),
      customBlockedApps: [...next.customBlockedApps].slice(0, MAX_ALLOWED_WINDOWS),
      pipAutoOpen: Boolean(next.pipAutoOpen),
      pipHighlightControls: Boolean(next.pipHighlightControls),
      pipFps: next.pipFps === 5 || next.pipFps === 15 ? next.pipFps : 10,
      emergencyHotkey:
        normalizeEmergencyHotkey(next.emergencyHotkey) ?? DEFAULT_DESKTOP_AUTOMATION_SETTINGS.emergencyHotkey,
      nonUiaFallback: next.nonUiaFallback === 'prompt' ? 'prompt' : 'pause',
    };
    this.fallbackSettings = cleanPersistent;
    this.persistSettings?.(cleanPersistent);
  }

  getSettings(sessionId?: string | null): DesktopAutomationSettings {
    return this.currentSettings(sessionId);
  }

  getStatus(): DesktopAutomationRunState {
    return {
      ...this.state,
      authorizedWindows: this.listAllAuthorizedWindows(),
    };
  }

  subscribeHandbackContinue(listener: (event: DesktopAutomationHandbackContinueEvent) => void): () => void {
    this.continueListeners.add(listener);
    return () => { this.continueListeners.delete(listener); };
  }

  setPipDetached(detached: boolean): DesktopAutomationRunState {
    if (detached && !this.state.active && !this.state.paused) return this.getStatus();
    if (this.state.pipDetached === detached) return this.getStatus();
    return this.updateState({ pipDetached: detached });
  }

  subscribe(listener: (state: DesktopAutomationRunState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitState(): void {
    const snapshot = this.getStatus();
    for (const listener of this.listeners) {
      try {
        listener(snapshot);
      } catch {
        // Ignore subscriber error so state broadcasts never stall.
      }
    }
  }

  private updateState(patch: Partial<DesktopAutomationRunState>): DesktopAutomationRunState {
    this.state = {
      ...this.state,
      ...patch,
      authorizedWindows: this.listAllAuthorizedWindows(),
      updatedAt: new Date().toISOString(),
    };
    if (!this.state.active && !this.state.paused) {
      this.state.sessionId = null;
      this.state.pausedReason = null;
      this.state.pipDetached = false;
    }
    this.emitState();
    return this.getStatus();
  }

  private assertEnabled(sessionId?: string | null): DesktopAutomationSettings {
    const settings = this.currentSettings(sessionId);
    if (!settings.enabled) {
      throw approvalDenied(td('errorDisabled'));
    }
    return settings;
  }

  private assertRunAllowed(expectedGen: number): void {
    if (this.disposed) {
      throw approvalDenied(td('errorEmergencyStopped'));
    }
    if (this.controlGeneration !== expectedGen) {
      throw approvalDenied(td('errorEmergencyStopped'));
    }
    if (this.state.paused) {
      throw approvalDenied(td('errorPausedForTakeover'));
    }
    if (!this.readStoredSettings().enabled) {
      throw approvalDenied(td('errorDisabled'));
    }
  }

  private evaluateBlockReason(window: { pid: number; processName: string }, custom?: readonly string[]): string | null {
    if (window.pid > 0 && this.getOwnPids().includes(window.pid)) {
      return td('errorOwnProcessBlocked');
    }
    const normalized = normalizeAppToken(window.processName);
    if (!normalized || normalized === 'unknown') {
      return td('errorUnknownProcessBlocked');
    }
    if (ownProcessNameTokens().has(normalized)) {
      return td('errorOwnProcessBlocked');
    }
    if (HARD_BLOCKED_APP_SET.has(normalized)) {
      return td('errorHardBlocked', { processName: window.processName });
    }
    const blocked = custom ?? this.readStoredSettings().customBlockedApps;
    if (blocked.some((entry) => normalizeAppToken(entry) === normalized)) {
      return td('errorCustomBlocked', { processName: window.processName });
    }
    return null;
  }

  private buildTargetGuard(target: {
    pid: number;
    processName: string;
    title?: string;
    className?: string;
  }): DesktopAutomationTargetGuard {
    const stored = this.readStoredSettings();
    return {
      expectedPid: target.pid,
      expectedProcessName: normalizeWindowProcessName(target.processName),
      ...(typeof target.title === 'string'
        ? { expectedTitle: normalizeWindowTitle(target.title) }
        : {}),
      ...(typeof target.className === 'string' && target.className.trim()
        ? { expectedClassName: target.className.trim() }
        : {}),
      blockedPids: [...new Set(this.getOwnPids())],
      blockedProcessNames: [
        ...ownProcessNameTokens(),
        ...HARD_BLOCKED_APP_SET,
        ...stored.customBlockedApps.map(normalizeAppToken),
      ].filter(Boolean),
    };
  }

  private isWindowAllowed(
    window: { hwnd: string; pid?: number; processName: string; title: string; className?: string },
    settings: DesktopAutomationSettings,
    sessionId?: string | null,
  ): boolean {
    const normProc = normalizeAppToken(window.processName);
    const normTitle = normalizeWindowTitle(window.title);
    const windowHwndLower = window.hwnd.toLowerCase();
    const normClass = typeof window.className === 'string' ? window.className.trim().toLowerCase() : '';
    const matchesClass = (grantClass?: string | null): boolean => {
      const normalized = typeof grantClass === 'string' ? grantClass.trim().toLowerCase() : '';
      return !normalized || normalized === normClass;
    };

    const scopeKey = resolveSessionScope(sessionId);
    const scopeMap = this.sessionGrantsBySession.get(scopeKey);
    if (scopeMap) {
      for (const grant of scopeMap.values()) {
        if (!matchesClass(grant.className)) continue;
        if (grant.boundHwnd && typeof grant.boundPid === 'number' && typeof window.pid === 'number') {
          if (
            grant.boundHwnd.toLowerCase() === windowHwndLower &&
            grant.boundPid === window.pid &&
            normalizeAppToken(grant.processName) === normProc &&
            grant.title === normTitle
          ) {
            return true;
          }
          continue;
        }
        if (normalizeAppToken(grant.processName) === normProc && grant.title === normTitle) {
          return true;
        }
      }
    }

    return settings.allowedWindows.some(
      (grant) =>
        grant.scope === 'persistent' &&
        matchesClass(grant.className) &&
        normalizeAppToken(grant.processName) === normProc &&
        normalizeWindowTitle(grant.title) === normTitle,
    );
  }

  private selectDriver(status: DesktopAutomationDriverStatus) {
    if (this.injected || this.disposed) return;
    const file = status.state === 'ready_managed' || status.state === 'ready_detected'
      ? status.executablePath ?? undefined : undefined;
    if (file === this.cuaPath) return;
    if (this.state.active || this.inFlightAccessCount) this.emergencyStop();
    else this.disposeBridges();
    this.currentBridge = file ? this.createCua(file) : undefined;
    this.captureBridge = this.currentBridge;
    this.cuaPath = file;
  }

  async getDriverStatus(): Promise<DesktopAutomationDriverStatus> {
    if (!this.manager) return driverStatus('unsupported');
    if (this.operation) return this.state.driverStatus ?? driverStatus('installing');
    if (!this.probe) {
      this.probe = this.manager.getDriverStatus().catch(err => driverStatus('invalid', String(err))).then(status => {
        if (!this.disposed && !this.operation) {
          this.selectDriver(status);
          this.updateState({ driverStatus: status });
        }
        return status;
      }).finally(() => { this.probe = undefined; });
    }
    return this.probe;
  }

  private async prepareDriver() {
    if (this.operation || this.disposed) throw unsupported(td('bridgeUnavailable'));
    if (!this.state.driverStatus) await this.getDriverStatus();
    if (this.operation || this.disposed) throw unsupported(td('bridgeUnavailable'));
  }

  installDriver(options?: { mirrorBaseUrl?: string }) {
    return this.changeDriver(true, options);
  }

  cancelDriverInstall() {
    if (!this.operation || !this.installing || this.operation.signal.aborted) return false;
    this.operation.abort();
    return true;
  }

  uninstallDriver() {
    return this.changeDriver(false);
  }

  private async changeDriver(install: boolean, options?: { mirrorBaseUrl?: string }) {
    if (!this.manager || this.operation || this.disposed) throw unsupported(td('bridgeUnavailable'));
    const controller = this.operation = new AbortController();
    this.installing = install;
    try {
      if (this.state.active || this.inFlightAccessCount) this.emergencyStop();
      else this.disposeBridges();
      this.cuaPath = undefined;
      this.currentBridge = undefined;
      this.captureBridge = undefined;
      if (install) this.updateState({ driverStatus: driverStatus('installing') });
      await this.probe;
      if (this.disposed) throw unsupported(td('bridgeUnavailable'));
      const status = install ? await this.manager.installDriver({
        ...options, signal: controller.signal,
        onProgress: progress => this.updateState({ driverStatus: { ...driverStatus('installing'), progress } }),
      }) : await this.manager.uninstallDriver();
      this.selectDriver(status);
      this.updateState({ driverStatus: status });
      return status;
    } catch (err) {
      const status = await this.manager.getDriverStatus().catch(error => driverStatus('invalid', String(error)));
      this.selectDriver(status);
      this.updateState({ driverStatus: status });
      throw err;
    } finally {
      this.installing = false;
      this.operation = undefined;
    }
  }

  async selfCheck(): Promise<DesktopAutomationSelfCheckResult> {
    if (this.manager && !this.injected) {
      await this.prepareDriver();
      if (this.cuaPath) {
        const status = this.state.driverStatus;
        const result = await this.bridge.selfCheck().catch((err: unknown) => ({
          available: false, runtimeVersion: null, error: String(err),
        }));
        return {
          ...result, error: result.error ?? undefined, engine: 'cua-driver', executablePath: this.cuaPath,
          runtimeVersion: status?.version ?? result.runtimeVersion, driverSource: status?.source,
          signatureValid: status?.signatureValid, telemetryDisabled: status?.telemetryDisabled,
        };
      }
    }
    if (!this.injected) {
      return { engine: 'cua-driver', available: false, runtimeVersion: null, executablePath: null,
        error: td(process.platform === 'win32' ? 'errorBridgeMissing' : 'errorWindowsOnly') };
    }
    try {
      const result = await this.bridge.selfCheck();
      return { ...result, engine: 'cua-driver', executablePath: null, error: result.error ?? undefined };
    } catch (err) {
      return { engine: 'cua-driver', available: false, runtimeVersion: null, executablePath: null, error: String(err) };
    }
  }

  async listWindows(sessionId?: string | null): Promise<DesktopAutomationWindowInfo[]> {
    const settings = this.assertEnabled(sessionId);
    if (this.manager && !this.injected) await this.prepareDriver();
    const rawWindows = await this.bridge.listWindows();
    const result: DesktopAutomationWindowInfo[] = [];
    for (const item of rawWindows) {
      if (this.evaluateBlockReason(item) !== null) {
        continue;
      }
      result.push({
        ...item,
        allowed: this.isWindowAllowed(item, settings, sessionId),
        blocked: false,
        blockReason: null,
      });
    }
    return result;
  }

  isEnabled() { return this.readStoredSettings().enabled; }

  isHardBlockedAppOrigin(origin: string) {
    if (!isCanonicalDesktopAppOrigin(origin)) return true;
    const token = origin.slice(6);
    return HARD_BLOCKED_APP_SET.has(token) || ownProcessNameTokens().has(token) ||
      this.readStoredSettings().customBlockedApps.some(entry => normalizeAppToken(entry) === token);
  }

  async resolveVaultTarget(hwnd: string, sessionId: string) {
    const generation = this.controlGeneration;
    this.assertRunAllowed(generation);
    if (this.manager && !this.injected) await this.prepareDriver();
    this.assertRunAllowed(generation);
    const needle = hwnd.trim().toLowerCase();
    const win = (await this.bridge.listWindows()).find(item => item.hwnd.toLowerCase() === needle);
    this.assertRunAllowed(generation);
    if (!win || !Number.isSafeInteger(win.pid) || win.pid <= 0 || this.evaluateBlockReason(win) ||
        !this.isWindowAllowed(win, this.assertEnabled(sessionId), sessionId)) throw approvalDenied('窗口不可用');
    let origin: string;
    try { origin = buildDesktopAppOrigin(win.processName); }
    catch { throw approvalDenied('窗口不可用'); }
    if (this.isHardBlockedAppOrigin(origin)) throw approvalDenied('窗口不可用');
    const { pid, processName, title } = win;
    return { hwnd: win.hwnd, pid, processName, title, origin, className: win.className };
  }

  async fillVaultSecret(input: {
    hwnd: string; sessionId: string; expectedPid: number; expectedOrigin: string;
    usernameNodeId?: string; passwordNodeId?: string; secret: { username: string; password: string };
    isStillAuthorized?: () => boolean;
  }): Promise<DesktopVaultFillResult> {
    const generation = this.controlGeneration;
    const { sessionId, usernameNodeId, passwordNodeId } = input;
    let target: Awaited<ReturnType<DesktopAutomationService['resolveVaultTarget']>> | undefined;
    let filledUsername = false;
    let reason: string | undefined;
    this.inFlightAccessCount++;
    try {
      target = await this.resolveVaultTarget(input.hwnd, sessionId);
      const resolved = target;
      const { hwnd, origin } = resolved;
      const check = () => {
        this.assertRunAllowed(generation);
        if (resolved.pid !== input.expectedPid || origin !== input.expectedOrigin || this.evaluateBlockReason(resolved) ||
            !this.isWindowAllowed(resolved, this.assertEnabled(sessionId), sessionId) ||
            input.isStillAuthorized?.() === false) throw approvalDenied('窗口授权已变化');
      };
      check();
      // 代填期间停止 PiP 抓屏，避免并发 get_window_state 替换元素令牌打断账号/密码连续写入。
      this.stopPipLoop();
      this.currentPipEpoch += 1;
      const hotkey = normalizeEmergencyHotkey(this.assertEnabled(sessionId).emergencyHotkey) ??
        DEFAULT_DESKTOP_AUTOMATION_SETTINGS.emergencyHotkey;
      if (this.nonUiaHwnds.has(hwnd) || !this.bridge.fillSecret) reason = 'NO_UIA_TREE';
      else if (!this.registerRuntimeHotkey(hotkey)) reason = 'HOTKEY_UNAVAILABLE';
      else {
        await this.bridge.fillSecret({ hwnd, usernameNodeId, passwordNodeId,
          username: usernameNodeId ? input.secret.username : undefined,
          password: passwordNodeId ? input.secret.password : undefined,
          guard: this.buildTargetGuard(resolved), check, onUsername: () => { filledUsername = true; } });
        check();
        filledUsername = !!usernameNodeId;
      }
    } catch (error) {
      reason = error instanceof BridgeProtocolError && ['NO_UIA_TREE', 'STALE_REVISION', 'NON_PASSWORD_CONTROL',
        'BACKGROUND_UNAVAILABLE', 'BACKGROUND_UIPI_BLOCKED', 'PASSWORD_BLOCKED', 'WINDOW_IDENTITY_MISMATCH']
        .includes(error.code.toUpperCase()) ? error.code.toUpperCase() : 'DRIVER_ERROR';
    } finally {
      this.inFlightAccessCount = Math.max(0, this.inFlightAccessCount - 1);
    }
    // 已处于暂停（如急停 emergency_stop）时保留原暂停语义，不覆盖为可续跑的 takeover。
    if (!this.disposed && !this.state.paused) {
      this.pauseForTakeover('takeover', target, sessionId);
    }
    const origin = target?.origin ??
      (isCanonicalDesktopAppOrigin(input.expectedOrigin) ? input.expectedOrigin : undefined);
    return { ok: !reason, status: reason ? 'manual_takeover_required' : 'filled', filledUsername,
      filledPassword: !reason && !!passwordNodeId, submitted: false, handedOver: true,
      hwnd: target?.hwnd ?? input.hwnd, ...(origin ? { origin } : {}), ...(reason ? { reason } : {}) };
  }

  private async ensureWindowAccess(
    hwnd: string,
    sessionId: string | null | undefined,
    startGen: number,
  ): Promise<Omit<DesktopAutomationWindowInfo, 'allowed' | 'blocked' | 'blockReason'>> {
    const normalizedHwnd = hwnd.trim();
    if (!normalizedHwnd) {
      throw validationError(td('errorInvalidWindowId'));
    }
    if (this.manager && !this.injected) {
      await this.prepareDriver();
      this.assertRunAllowed(startGen);
    }
    this.inFlightAccessCount += 1;
    try {
      this.assertRunAllowed(startGen);
      const rawWindows = await this.bridge.listWindows();
      this.assertRunAllowed(startGen);

      const target = rawWindows.find((item) => item.hwnd.toLowerCase() === normalizedHwnd.toLowerCase());
      if (!target) {
        throw validationError(td('errorWindowNotFound', { hwnd: normalizedHwnd }));
      }
      const blockReason = this.evaluateBlockReason(target);
      if (blockReason) {
        throw approvalDenied(blockReason);
      }
      const settings = this.currentSettings(sessionId);
      if (this.isWindowAllowed(target, settings, sessionId)) {
        return target;
      }
      if (!this.confirmWindowAuthorization) {
        throw approvalDenied(td('errorWindowNotAllowed', { title: target.title, processName: target.processName }));
      }
      const decision = await this.confirmWindowAuthorization({
        hwnd: target.hwnd,
        pid: target.pid,
        processName: target.processName,
        title: target.title,
        hotkey: settings.emergencyHotkey,
      });
      this.assertRunAllowed(startGen);

      if (decision === 'deny') {
        throw approvalDenied(td('errorWindowNotAllowed', { title: target.title, processName: target.processName }));
      }

      // Re-enumerate before issuing grant: abort if HWND closed or identity mutated during modal prompt.
      const verifiedWindows = await this.bridge.listWindows();
      this.assertRunAllowed(startGen);
      const verified = verifiedWindows.find((item) => item.hwnd.toLowerCase() === normalizedHwnd.toLowerCase());
      if (!verified) {
        throw validationError(td('errorWindowNotFound', { hwnd: normalizedHwnd }));
      }
      const verifiedBlock = this.evaluateBlockReason(verified);
      if (verifiedBlock) {
        throw approvalDenied(verifiedBlock);
      }
      const targetClass = typeof target.className === 'string' ? target.className.trim().toLowerCase() : '';
      const verifiedClass = typeof verified.className === 'string' ? verified.className.trim().toLowerCase() : '';
      if (
        verified.pid !== target.pid ||
        normalizeAppToken(verified.processName) !== normalizeAppToken(target.processName) ||
        normalizeWindowTitle(verified.title) !== normalizeWindowTitle(target.title) ||
        targetClass !== verifiedClass
      ) {
        throw approvalDenied(td('errorIdentityMismatch'));
      }

      const granted = this.authorizeWindowInternal({
        processName: verified.processName,
        title: verified.title,
        className: verified.className ?? null,
        scope: decision,
        sessionId: resolveSessionScope(sessionId),
        boundHwnd: decision === 'session' ? verified.hwnd : null,
        boundPid: decision === 'session' ? verified.pid : null,
      });
      if (!granted.ok) {
        throw validationError(granted.error ?? td('saveFailed'));
      }
      return verified;
    } finally {
      this.inFlightAccessCount = Math.max(0, this.inFlightAccessCount - 1);
    }
  }

  private authorizeWindowInternal(input: {
    processName: string;
    title: string;
    className?: string | null;
    scope: 'session' | 'persistent';
    sessionId?: string | null;
    boundHwnd?: string | null;
    boundPid?: number | null;
  }): { ok: boolean; allowedWindows: DesktopAutomationAllowedWindow[]; error?: string } {
    const processName = normalizeWindowProcessName(input.processName);
    const title = normalizeWindowTitle(input.title);
    const className = typeof input.className === 'string' && input.className.trim() ? input.className.trim() : undefined;
    if (!processName) {
      throw validationError(td('errorInvalidWindowId'));
    }
    const blockReason = this.evaluateBlockReason({ pid: -1, processName });
    if (blockReason) {
      throw approvalDenied(blockReason);
    }
    const id = buildAllowedWindowId(processName, title);
    const scopeKey = resolveSessionScope(input.sessionId);
    const grant: SessionWindowGrant = {
      id,
      processName,
      title,
      ...(className ? { className } : {}),
      scope: input.scope,
      grantedAt: new Date().toISOString(),
      sessionId: scopeKey,
      ...(input.boundHwnd ? { boundHwnd: input.boundHwnd } : {}),
      ...(typeof input.boundPid === 'number' ? { boundPid: input.boundPid } : {}),
    };
    let sessionGrantCount = 0;
    for (const scopeMap of this.sessionGrantsBySession.values()) sessionGrantCount += scopeMap.size;

    if (input.scope === 'persistent') {
      const stored = this.readStoredSettings();
      const normProc = normalizeAppToken(processName);
      const nextPersistent = stored.allowedWindows.filter(
        (item) =>
          item.id !== id &&
          !(normalizeAppToken(item.processName) === normProc && normalizeWindowTitle(item.title) === title),
      );
      const replacesSession = this.sessionGrantsBySession.get(scopeKey)?.has(id) ?? false;
      const countAfterGrant = nextPersistent.length + sessionGrantCount + (replacesSession ? 0 : 1);
      if (countAfterGrant > MAX_ALLOWED_WINDOWS) {
        return {
          ok: false,
          allowedWindows: this.listAllAuthorizedWindows(),
          error: td('allowlistFull', { max: MAX_ALLOWED_WINDOWS }),
        };
      }
      nextPersistent.push({
        id: grant.id,
        processName: grant.processName,
        title: grant.title,
        ...(grant.className ? { className: grant.className } : {}),
        scope: 'persistent',
        grantedAt: grant.grantedAt,
      });
      try {
        this.persistStoredSettings({
          ...stored,
          allowedWindows: nextPersistent,
        });
      } catch (err) {
        return {
          ok: false,
          allowedWindows: this.listAllAuthorizedWindows(),
          error: err instanceof Error ? err.message : td('saveFailed'),
        };
      }
      // Remove duplicate session grant only after persistent write succeeds
      this.sessionGrantsBySession.get(scopeKey)?.delete(id);
    } else {
      const map = this.sessionGrantsBySession.get(scopeKey) ?? new Map<string, SessionWindowGrant>();
      if (!map.has(id) && this.readStoredSettings().allowedWindows.length + sessionGrantCount >= MAX_ALLOWED_WINDOWS) {
        return {
          ok: false,
          allowedWindows: this.listAllAuthorizedWindows(),
          error: td('allowlistFull', { max: MAX_ALLOWED_WINDOWS }),
        };
      }
      map.set(id, grant);
      this.sessionGrantsBySession.set(scopeKey, map);
    }

    const allowedWindows = this.listAllAuthorizedWindows();
    this.updateState({});
    return { ok: true, allowedWindows };
  }

  authorizeWindow(input: {
    processName: string;
    title: string;
    scope: 'session' | 'persistent';
    sessionId?: string | null;
    hwnd?: string | null;
    pid?: number | null;
    className?: string | null;
  }): { ok: boolean; allowedWindows: DesktopAutomationAllowedWindow[]; error?: string } {
    const trimmedSessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : '';
    if (input.scope === 'session' && !trimmedSessionId) {
      return {
        ok: false,
        allowedWindows: this.listAllAuthorizedWindows(),
        error: td('allowlistSessionRequired'),
      };
    }
    return this.authorizeWindowInternal({
      processName: input.processName,
      title: input.title,
      className: input.className ?? null,
      scope: input.scope,
      sessionId: input.scope === 'session' ? trimmedSessionId : null,
      boundHwnd: input.scope === 'session' ? (input.hwnd ?? null) : null,
      boundPid: input.scope === 'session' ? (input.pid ?? null) : null,
    });
  }

  revokeWindow(
    idOrProcessName: string,
  ): { ok: boolean; allowedWindows: DesktopAutomationAllowedWindow[]; error?: string } {
    const needle = idOrProcessName.trim();
    const needleProc = normalizeAppToken(needle);

    const matchesGrant = (grant: { id: string; processName: string; title: string }) =>
      grant.id === needle ||
      normalizeAppToken(grant.processName) === needleProc ||
      buildAllowedWindowId(grant.processName, grant.title) === needle;

    const stored = this.readStoredSettings();
    const nextPersistent = stored.allowedWindows.filter((item) => !matchesGrant(item));
    if (nextPersistent.length !== stored.allowedWindows.length) {
      try {
        this.persistStoredSettings({
          ...stored,
          allowedWindows: nextPersistent,
        });
      } catch (err) {
        return {
          ok: false,
          allowedWindows: this.listAllAuthorizedWindows(),
          error: err instanceof Error ? err.message : td('saveFailed'),
        };
      }
    }
    const revoked = new Set<string>();
    let unbound = nextPersistent.length !== stored.allowedWindows.length;
    for (const [sessionId, scopeMap] of this.sessionGrantsBySession) {
      for (const [id, grant] of scopeMap) {
        if (!matchesGrant(grant) && grant.boundHwnd?.toLowerCase() !== needle.toLowerCase()) continue;
        if (grant.boundHwnd) revoked.add(grant.boundHwnd.toLowerCase());
        else unbound = true;
        scopeMap.delete(id);
      }
      if (scopeMap.size === 0) this.sessionGrantsBySession.delete(sessionId);
    }

    // 持久授权按进程或标题撤销，可能同时匹配多个句柄。
    if (unbound) this.onVaultRevoked?.();
    else for (const hwnd of revoked) this.onVaultRevoked?.(hwnd);
    // Invalidate any in-flight run or live PiP matching the revoked target immediately.
    let targetAffected = false;
    for (const run of this.activeRuns.values()) {
      const runId = buildAllowedWindowId(run.processName, run.title);
      if (
        run.hwnd === needle ||
        runId === needle ||
        normalizeAppToken(run.processName) === needleProc
      ) {
        targetAffected = true;
        break;
      }
    }
    if (
      this.state.targetHwnd &&
      (this.state.targetHwnd === needle ||
        (this.state.processName &&
          (normalizeAppToken(this.state.processName) === needleProc ||
            buildAllowedWindowId(this.state.processName, this.state.targetTitle ?? '') === needle)))
    ) {
      targetAffected = true;
    }

    if (targetAffected || this.inFlightAccessCount > 0) {
      this.controlGeneration += 1;
      this.activeRuns.clear();
      this.disposeBridges();
      this.currentPipEpoch += 1;
      this.stopPipLoop();
      this.unregisterRuntimeHotkey();
      this.updateState({
        active: false,
        currentAction: null,
        highlightBounds: null,
        frameDataUrl: null,
        frameSize: null,
        observedFps: null,
      });
    } else {
      this.updateState({});
    }

    return { ok: true, allowedWindows: this.listAllAuthorizedWindows() };
  }

  handleSettingsChanged(next?: DesktopAutomationSettings): void {
    const latest = next ?? this.readStoredSettings();
    if (!latest.enabled) this.onVaultRevoked?.();
    let affected = !latest.enabled || this.inFlightAccessCount > 0;
    for (const run of this.activeRuns.values()) {
      if (!latest.enabled || this.evaluateBlockReason(run) !== null || !this.isWindowAllowed(run, latest, run.sessionId)) {
        affected = true;
        break;
      }
    }
    if (
      this.state.targetHwnd &&
      (!latest.enabled ||
        this.evaluateBlockReason({ pid: -1, processName: this.state.processName ?? '' }) !== null)
    ) {
      affected = true;
    }
    if (!affected) {
      this.updateState({});
      return;
    }
    this.controlGeneration += 1;
    this.activeRuns.clear();
    this.stopPipLoop();
    this.unregisterRuntimeHotkey();
    this.disposeBridges();
    this.currentPipEpoch += 1;
    this.updateState({
      active: false,
      currentAction: null,
      highlightBounds: null,
      frameDataUrl: null,
      frameSize: null,
      observedFps: null,
    });
  }

  testHotkey(raw: string): { ok: boolean; normalized: string | null; error?: string } {
    const normalized = normalizeEmergencyHotkey(raw);
    if (!normalized) {
      return { ok: false, normalized: null, error: td('hotkeyInvalid') };
    }
    if (!this.globalShortcut || this.registeredHotkey === normalized) {
      return { ok: true, normalized };
    }
    let registered: boolean;
    try {
      registered = this.globalShortcut.register(normalized, () => undefined);
    } catch {
      registered = false;
    }
    if (!registered) {
      return { ok: false, normalized, error: td('hotkeyOccupied', { hotkey: normalized }) };
    }
    try {
      this.globalShortcut.unregister(normalized);
    } catch {
      // Ignore cleanup failures during probe
    }
    return { ok: true, normalized };
  }

  private registerRuntimeHotkey(hotkey: string): boolean {
    const valid = normalizeEmergencyHotkey(hotkey) ?? DEFAULT_DESKTOP_AUTOMATION_SETTINGS.emergencyHotkey;
    if (!this.globalShortcut) return true;
    if (this.registeredHotkey === valid) return true;
    const previous = this.registeredHotkey;
    let ok: boolean;
    try {
      ok = this.globalShortcut.register(valid, () => {
        void this.emergencyStop();
      });
    } catch {
      ok = false;
    }
    if (!ok) {
      return false;
    }
    this.registeredHotkey = valid;
    if (previous && previous !== valid) {
      try {
        this.globalShortcut.unregister(previous);
      } catch {
        // Ignore cleanup failure for replaced shortcut
      }
    }
    return true;
  }

  private unregisterRuntimeHotkey(): void {
    if (!this.globalShortcut || !this.registeredHotkey) {
      this.registeredHotkey = null;
      return;
    }
    const current = this.registeredHotkey;
    this.registeredHotkey = null;
    try {
      this.globalShortcut.unregister(current);
    } catch {
      // Ignore already unregistered hotkey on shutdown.
    }
  }

  private disposeBridges(): void {
    this.currentBridge?.dispose();
    if (this.captureBridge !== this.currentBridge) {
      this.captureBridge?.dispose();
    }
  }

  private stopPipLoop(): void {
    if (this.frameTimer) {
      clearInterval(this.frameTimer);
      this.frameTimer = null;
    }
    this.frameInFlight = false;
    this.frameTimestamps = [];
    this.consecutiveCaptureErrors = 0;
    this.lastValidFrameAt = 0;
  }

  private markCaptureDegraded(now: number): void {
    this.consecutiveCaptureErrors += 1;
    this.frameTimestamps = this.frameTimestamps.filter((ts) => now - ts <= 2000);
    if (
      this.consecutiveCaptureErrors >= 2 ||
      (this.lastValidFrameAt > 0 && now - this.lastValidFrameAt > 2500) ||
      this.frameTimestamps.length === 0
    ) {
      this.frameTimestamps = [];
      this.updateState({ frameDataUrl: null, observedFps: 0 });
    }
  }

  private startPipLoop(
    target: {
      hwnd: string;
      pid: number;
      processName: string;
      title: string;
      className?: string;
      bounds?: DesktopAutomationBounds;
    },
    fps: 5 | 10 | 15,
    sessionId: string | null | undefined,
    startGen: number,
    pipEpoch: number,
  ): void {
    this.stopPipLoop();
    const intervalMs = Math.max(50, Math.round(1000 / fps));
    const guard = this.buildTargetGuard(target);
    const fallbackSize =
      target.bounds && target.bounds.width > 0 && target.bounds.height > 0
        ? { width: target.bounds.width, height: target.bounds.height }
        : null;
    this.frameTimer = setInterval(() => {
      if (
        this.disposed ||
        this.controlGeneration !== startGen ||
        this.currentPipEpoch !== pipEpoch ||
        !this.state.active ||
        this.state.paused ||
        this.state.targetHwnd !== target.hwnd
      ) {
        return;
      }
      const now = Date.now();
      if (this.state.frameDataUrl && now - this.lastValidFrameAt > 2500) {
        this.markCaptureDegraded(now);
      }
      if (this.frameInFlight) return;
      const latestSettings = this.currentSettings(sessionId);
      if (
        !latestSettings.enabled ||
        this.evaluateBlockReason(target) !== null ||
        !this.isWindowAllowed(target, latestSettings, sessionId)
      ) {
        this.stopPipLoop();
        this.updateState({
          active: false,
          frameDataUrl: null,
          frameSize: null,
          observedFps: null,
          highlightBounds: null,
        });
        return;
      }
      this.frameInFlight = true;
      void (this.captureBridge ?? this.bridge)
        .captureWindow(target.hwnd, guard)
        .then((snap) => {
          if (
            this.disposed ||
            this.controlGeneration !== startGen ||
            this.currentPipEpoch !== pipEpoch ||
            !this.state.active ||
            this.state.paused ||
            this.state.targetHwnd !== target.hwnd
          ) {
            return;
          }
          const checkSettings = this.currentSettings(sessionId);
          if (!checkSettings.enabled || !this.isWindowAllowed(target, checkSettings, sessionId)) {
            this.stopPipLoop();
            return;
          }
          const now = Date.now();
          const frameSize =
            snap?.frameWidth && snap?.frameHeight
              ? { width: snap.frameWidth, height: snap.frameHeight }
              : snap?.bounds && snap.bounds.width > 0 && snap.bounds.height > 0
                ? { width: snap.bounds.width, height: snap.bounds.height }
                : fallbackSize;
          if (snap?.frameDataUrl) {
            this.consecutiveCaptureErrors = 0;
            this.lastValidFrameAt = now;
            this.frameTimestamps.push(now);
            this.frameTimestamps = this.frameTimestamps.filter((ts) => now - ts <= 2000);
            const windowSpanSec =
              this.frameTimestamps.length > 1
                ? Math.max(0.5, (now - this.frameTimestamps[0]!) / 1000)
                : 1;
            const observedFps = Math.max(
              1,
              Math.min(fps, Math.round(this.frameTimestamps.length / windowSpanSec)),
            );
            this.updateState({
              frameDataUrl: snap.frameDataUrl,
              ...(frameSize ? { frameSize } : {}),
              observedFps,
            });
          } else {
            this.markCaptureDegraded(now);
          }
        })
        .catch((err) => {
          if (
            this.disposed ||
            this.controlGeneration !== startGen ||
            this.currentPipEpoch !== pipEpoch ||
            !this.state.active ||
            this.state.paused ||
            this.state.targetHwnd !== target.hwnd
          ) {
            return;
          }
          if (
            err instanceof BridgeProtocolError &&
            (err.code === 'WINDOW_IDENTITY_MISMATCH' ||
              err.code === 'TARGET_BLOCKED' ||
              err.code === 'IDENTITY_UNKNOWN' ||
              err.code === 'WINDOW_NOT_FOUND')
          ) {
            this.stopPipLoop();
            this.updateState({
              active: false,
              frameDataUrl: null,
              frameSize: null,
              observedFps: null,
              highlightBounds: null,
            });
            return;
          }
          this.markCaptureDegraded(Date.now());
        })
        .finally(() => {
          if (this.currentPipEpoch === pipEpoch) this.frameInFlight = false;
        });
    }, intervalMs);
    this.frameTimer.unref?.();
  }

  private beginRun(
    window: {
      hwnd: string;
      pid: number;
      title: string;
      processName: string;
      className?: string;
      bounds: DesktopAutomationBounds;
    },
    actionLabel: string,
    settings: DesktopAutomationSettings,
    sessionId: string | null | undefined,
    startGen: number,
  ): number {
    this.assertRunAllowed(startGen);
    const hotkey = normalizeEmergencyHotkey(settings.emergencyHotkey) ?? DEFAULT_DESKTOP_AUTOMATION_SETTINGS.emergencyHotkey;
    if (!this.registerRuntimeHotkey(hotkey)) {
      throw approvalDenied(td('errorHotkeyRegisterFailed', { hotkey }));
    }
    this.runSequence += 1;
    const epoch = this.runSequence;
    this.currentPipEpoch = epoch;
    const targetSwitched = this.state.targetHwnd !== window.hwnd;
    if (targetSwitched) {
      this.consecutiveCaptureErrors = 0;
      this.lastValidFrameAt = 0;
    }
    const fallbackFrameSize =
      window.bounds.width > 0 && window.bounds.height > 0
        ? { width: window.bounds.width, height: window.bounds.height }
        : null;
    this.activeRuns.set(epoch, {
      hwnd: window.hwnd,
      pid: window.pid,
      processName: window.processName,
      title: window.title,
      ...(window.className ? { className: window.className } : {}),
      sessionId: sessionId ?? null,
    });
    this.updateState({
      sessionId: sessionId ?? this.state.sessionId ?? null,
      pausedReason: null,
      active: true,
      paused: false,
      nonUiaNeedTakeover: false,
      targetHwnd: window.hwnd,
      targetTitle: window.title,
      processName: window.processName,
      currentAction: actionLabel,
      hotkey,
      ...(targetSwitched
        ? {
            frameDataUrl: null,
            frameSize: fallbackFrameSize,
            observedFps: null,
            highlightBounds: null,
          }
        : {}),
    });
    if (settings.pipAutoOpen) {
      this.startPipLoop(window, settings.pipFps, sessionId, startGen, epoch);
    }
    return epoch;
  }

  private finishRun(epoch: number, preservePauseState = false): void {
    if (!this.activeRuns.delete(epoch)) return;
    if (this.emergencyCancelledEpoch >= epoch || preservePauseState || this.activeRuns.size > 0 || this.state.paused) {
      return;
    }
    this.stopPipLoop();
    this.unregisterRuntimeHotkey();
    this.updateState({
      active: false,
      currentAction: null,
      highlightBounds: null,
      observedFps: null,
    });
  }

  private convertBridgeError(err: unknown): never {
    if (err instanceof BridgeProtocolError) {
      if (err.code === 'FORBIDDEN_HOTKEY') throw approvalDenied(td('errorForbiddenHotkey'));
      if (err.code === 'INVALID_BOUNDS') throw validationError(td('errorInvalidBounds'));
      if (err.code === 'BACKGROUND_UNAVAILABLE' || err.code === 'FOREGROUND_UNAVAILABLE') {
        throw unsupported(td(err.code === 'BACKGROUND_UNAVAILABLE' ? 'errorBackgroundUnavailablePaused' : 'errorForegroundUnavailable',
          { title: this.state.targetTitle ?? '' }));
      }
      if (err.code === 'PASSWORD_BLOCKED') {
        throw approvalDenied(td('errorPasswordControl'));
      }
      if (err.code === 'WINDOW_IDENTITY_MISMATCH') {
        throw approvalDenied(td('errorIdentityMismatch'));
      }
      if (err.code === 'IDENTITY_UNKNOWN') {
        throw approvalDenied(td('errorUnknownProcessBlocked'));
      }
      if (err.code === 'TARGET_BLOCKED') {
        throw approvalDenied(err.message);
      }
    }
    throw err;
  }

  async inspectWindow(hwnd: string, sessionId?: string | null): Promise<DesktopAutomationInspectResult> {
    this.assertEnabled(sessionId);
    const startGen = this.controlGeneration;
    this.assertRunAllowed(startGen);
    const target = await this.ensureWindowAccess(hwnd, sessionId, startGen);
    const latestSettings = this.assertEnabled(sessionId);
    const epoch = this.beginRun(target, td('actionInspecting'), latestSettings, sessionId, startGen);
    let keepPaused = false;
    try {
      const result = await this.bridge.inspectWindow(target.hwnd, this.buildTargetGuard(target));
      this.assertRunAllowed(startGen);
      if (this.emergencyCancelledEpoch >= epoch) {
        keepPaused = true;
        throw approvalDenied(td('errorEmergencyStopped'));
      }
      const passwordNodes = new Set<string>();
      const boundsMap = new Map<string, DesktopAutomationBounds>();
      const refWindowBounds =
        result.windowBounds && result.windowBounds.width > 0 && result.windowBounds.height > 0
          ? result.windowBounds
          : target.bounds;
      for (const node of result.nodes ?? []) {
        if (node.isPassword) passwordNodes.add(node.id);
        const normalized = normalizeHighlightBounds(node.bounds, refWindowBounds);
        if (normalized) {
          boundsMap.set(node.id, normalized);
        }
      }
      this.passwordNodeIdsByHwnd.set(target.hwnd, passwordNodes);
      this.nodeBoundsByHwnd.set(target.hwnd, boundsMap);

      const frameSize =
        refWindowBounds.width > 0 && refWindowBounds.height > 0
          ? { width: refWindowBounds.width, height: refWindowBounds.height }
          : null;
      if ('frameDataUrl' in result && this.currentPipEpoch === epoch && this.state.targetHwnd === target.hwnd) {
        if (result.frameDataUrl) {
          this.lastValidFrameAt = Date.now();
          this.consecutiveCaptureErrors = 0;
        }
        this.updateState({
          frameDataUrl: result.frameDataUrl ?? null,
          ...(frameSize ? { frameSize } : {}),
        });
      }

      if (result.hasUiaTree) {
        this.nonUiaHwnds.delete(target.hwnd);
        return result;
      }

      this.nonUiaHwnds.add(target.hwnd);
      const fallbackSettings = this.currentSettings(sessionId);
      if (fallbackSettings.nonUiaFallback === 'pause') {
        keepPaused = this.currentPipEpoch === epoch;
        if (keepPaused) this.pauseForNoUiaTree(target, sessionId ?? null);
        return {
          ...result,
          pausedForTakeover: keepPaused,
          fallbackAction: keepPaused ? 'pause' : 'prompt',
          message: td(keepPaused ? 'errorNoUiaTreePaused' : 'errorNoUiaTreePrompt', { title: target.title }),
        };
      }
      return {
        ...result,
        pausedForTakeover: false,
        fallbackAction: 'prompt',
        message: td('errorNoUiaTreePrompt', { title: target.title }),
      };
    } catch (err) {
      if (this.emergencyCancelledEpoch >= epoch || this.state.paused) {
        keepPaused = this.state.paused;
      }
      this.convertBridgeError(err);
    } finally {
      this.finishRun(epoch, keepPaused);
    }
  }

  async actWindow(input: DesktopActWindowInput & { sessionId?: string | null }): Promise<DesktopAutomationActResult> {
    const { sessionId, ...args } = input;
    this.assertEnabled(sessionId);
    const startGen = this.controlGeneration;
    this.assertRunAllowed(startGen);
    const validated = validateDesktopAction(args);
    const { nodeId = '', action } = validated;
    const target = { ...await this.ensureWindowAccess(validated.hwnd, sessionId, startGen) };
    const checkPassword = () => {
      const passwordIds = this.passwordNodeIdsByHwnd.get(target.hwnd);
      if ((nodeId && passwordIds?.has(nodeId)) ||
          (!nodeId && passwordIds?.size && (action === 'press_key' || action === 'hotkey'))) {
        throw approvalDenied(td('errorPasswordControl'));
      }
    };
    checkPassword();
    const settings = this.assertEnabled(input.sessionId);
    if (this.nonUiaHwnds.has(target.hwnd)) {
      return this.handleNoUiaTree(target, nodeId, input.action, settings.nonUiaFallback === 'pause', sessionId);
    }

    const epoch = this.beginRun(target, td('actionActing', { action: input.action }), settings, input.sessionId, startGen);
    const cachedHighlight = this.nodeBoundsByHwnd.get(target.hwnd)?.get(nodeId) ?? null;
    if (cachedHighlight) {
      this.updateState({ highlightBounds: cachedHighlight });
    }
    let preservePaused = false;
    try {
      const checkRun = () => {
        this.assertRunAllowed(startGen);
        if (this.emergencyCancelledEpoch >= epoch) throw approvalDenied(td('errorEmergencyStopped'));
      };
      const pause = (errorCode: 'BACKGROUND_UNAVAILABLE' | 'FOREGROUND_UNAVAILABLE') => {
        checkRun();
        preservePaused = true;
        this.pauseForTakeover(errorCode === 'FOREGROUND_UNAVAILABLE' ? 'foreground_unavailable' : 'background_unavailable', target, sessionId);
        return { ok: false, acted: false, action, nodeId, pausedForTakeover: true, errorCode,
          message: td(errorCode === 'BACKGROUND_UNAVAILABLE' ? 'errorBackgroundUnavailablePaused' : 'errorForegroundUnavailable',
            { title: target.title }) };
      };
      let result: Awaited<ReturnType<DesktopAutomationBridgePort['actWindow']>>;
      try {
        result = await this.bridge.actWindow({ ...validated, hwnd: target.hwnd,
          deliveryMode: 'background', guard: this.buildTargetGuard(target) });
      } catch (err) {
        if (!(err instanceof BridgeProtocolError) || err.code !== 'BACKGROUND_UNAVAILABLE') throw err;
        checkRun();
        if (!this.confirmForegroundEscalation) return pause('BACKGROUND_UNAVAILABLE');
        this.inFlightAccessCount++;
        try {
          const { hwnd, pid, processName, title, className } = target;
          const decision = await this.confirmForegroundEscalation({
            hwnd, pid, processName, title, action, hotkey: this.state.hotkey,
          });
          checkRun();
          if (decision === 'takeover') return pause('BACKGROUND_UNAVAILABLE');
          if (decision !== 'allow_once') throw approvalDenied(td('errorForegroundDenied', { title }));
          this.assertEnabled(sessionId);
          const verified = (await this.bridge.listWindows()).find(w => w.hwnd.toLowerCase() === hwnd.toLowerCase());
          checkRun();
          const latest = this.assertEnabled(sessionId);
          if (!verified || this.evaluateBlockReason(verified) || verified.pid !== pid ||
              verified.processName !== processName || verified.title !== title || verified.className !== className ||
              !this.isWindowAllowed(verified, latest, sessionId)) {
            throw approvalDenied(td('errorIdentityMismatch'));
          }
          checkPassword();
          try {
            result = await this.bridge.actWindow({ ...validated, hwnd,
              deliveryMode: 'foreground', guard: this.buildTargetGuard(verified) });
          } catch (failure) {
            if (failure instanceof BridgeProtocolError && failure.code === 'FOREGROUND_UNAVAILABLE') {
              return pause('FOREGROUND_UNAVAILABLE');
            }
            throw failure;
          }
        } finally {
          this.inFlightAccessCount--;
        }
      }
      checkRun();
      const refWindowBounds =
        result.windowBounds && result.windowBounds.width > 0 && result.windowBounds.height > 0
          ? result.windowBounds
          : target.bounds;
      const normalizedBounds = normalizeHighlightBounds(result.bounds, refWindowBounds) ?? cachedHighlight;
      const frameSize =
        refWindowBounds.width > 0 && refWindowBounds.height > 0
          ? { width: refWindowBounds.width, height: refWindowBounds.height }
          : null;
      if (this.currentPipEpoch === epoch && this.state.targetHwnd === target.hwnd) {
        if ('frameDataUrl' in result && result.frameDataUrl) {
          this.lastValidFrameAt = Date.now();
          this.consecutiveCaptureErrors = 0;
        }
        this.updateState({
          highlightBounds: normalizedBounds,
          ...(frameSize ? { frameSize } : {}),
          ...('frameDataUrl' in result ? { frameDataUrl: result.frameDataUrl ?? null } : {}),
        });
      }
      return {
        ok: true,
        acted: result.acted,
        action: result.action,
        nodeId: result.nodeId,
        bounds: result.bounds,
        frameDataUrl: result.frameDataUrl ?? null,
      };
    } catch (err) {
      if (this.emergencyCancelledEpoch >= epoch || this.state.paused) {
        preservePaused = this.state.paused;
      }
      if (err instanceof BridgeProtocolError && err.code === 'NO_UIA_TREE') {
        this.assertRunAllowed(startGen);
        this.nonUiaHwnds.add(target.hwnd);
        preservePaused = settings.nonUiaFallback === 'pause' && this.currentPipEpoch === epoch;
        return this.handleNoUiaTree(target, nodeId, input.action, preservePaused, sessionId);
      }
      this.convertBridgeError(err);
    } finally {
      this.finishRun(epoch, preservePaused);
    }
  }

  private handleNoUiaTree(
    target: { hwnd: string; title: string; processName: string },
    nodeId: string,
    action: string,
    pause: boolean,
    sessionId?: string | null,
  ): DesktopAutomationActResult {
    if (pause) {
      this.pauseForNoUiaTree(target, sessionId);
      return {
        ok: false,
        action,
        nodeId,
        pausedForTakeover: true,
        errorCode: 'NO_UIA_TREE',
        message: td('errorNoUiaTreePaused', { title: target.title }),
      };
    }
    return {
      ok: false,
      action,
      nodeId,
      pausedForTakeover: false,
      errorCode: 'NO_UIA_TREE',
      message: td('errorNoUiaTreePrompt', { title: target.title }),
    };
  }

  private pauseForNoUiaTree(
    target: { hwnd: string; title: string; processName: string },
    sessionId = this.state.sessionId,
  ): void {
    this.pauseForTakeover('non_uia', target, sessionId);
  }

  takeover(sessionId?: string | null): DesktopAutomationRunState {
    if (this.state.paused) return this.getStatus();
    const explicitSessionId = typeof sessionId === 'string' && sessionId.trim() ? sessionId.trim() : null;
    const activeSessionId = [...this.activeRuns.values()].at(-1)?.sessionId ?? null;
    const resolvedSessionId = explicitSessionId ?? this.state.sessionId ?? activeSessionId;
    return this.pauseForTakeover('takeover', undefined, resolvedSessionId);
  }

  private pauseForTakeover(
    pausedReason: Exclude<DesktopAutomationPausedReason, 'emergency_stop'>,
    target?: { hwnd: string; title: string; processName: string },
    sessionId = this.state.sessionId,
  ): DesktopAutomationRunState {
    this.controlGeneration += 1;
    this.activeRuns.clear();
    this.stopPipLoop();
    this.unregisterRuntimeHotkey();
    this.disposeBridges();
    return this.updateState({
      active: false,
      pausedReason,
      sessionId: sessionId ?? null,
      ...(target && { targetHwnd: target.hwnd, targetTitle: target.title, processName: target.processName }),
      paused: true,
      nonUiaNeedTakeover: true,
      currentAction: null,
      highlightBounds: null,
      observedFps: null,
    });
  }

  handback(options?: { resume?: boolean }): DesktopAutomationRunState {
    if (!this.state.paused) return this.getStatus();
    const { pausedReason, sessionId, targetTitle, processName } = this.state;
    this.unregisterRuntimeHotkey();
    const state = this.updateState({
      active: false,
      paused: false,
      nonUiaNeedTakeover: false,
      currentAction: null,
      highlightBounds: null,
    });
    if (options?.resume === true && pausedReason != null && pausedReason !== 'emergency_stop' && sessionId) {
      const event = { token: randomUUID(), sessionId, targetTitle, processName };
      for (const listener of this.continueListeners) {
        try { listener(event); } catch { /* 单个窗口失效不影响其他订阅者。 */ }
      }
    }
    return state;
  }

  emergencyStop(): DesktopAutomationRunState {
    this.onVaultRevoked?.();
    this.controlGeneration += 1;
    this.emergencyCancelledEpoch = Math.max(this.emergencyCancelledEpoch, this.runSequence + 1);
    this.runSequence = this.emergencyCancelledEpoch;
    this.activeRuns.clear();
    this.stopPipLoop();
    this.unregisterRuntimeHotkey();
    this.sessionGrantsBySession.clear();
    this.passwordNodeIdsByHwnd.clear();
    this.nodeBoundsByHwnd.clear();
    this.nonUiaHwnds.clear();
    this.disposeBridges();
    return this.updateState({
      active: false,
      sessionId: null,
      pausedReason: 'emergency_stop',
      paused: true,
      nonUiaNeedTakeover: false,
      currentAction: null,
      highlightBounds: null,
      frameDataUrl: null,
      frameSize: null,
      observedFps: null,
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.cancelDriverInstall();
    this.controlGeneration += 1;
    this.activeRuns.clear();
    this.stopPipLoop();
    this.unregisterRuntimeHotkey();
    this.sessionGrantsBySession.clear();
    this.passwordNodeIdsByHwnd.clear();
    this.nodeBoundsByHwnd.clear();
    this.nonUiaHwnds.clear();
    this.disposeBridges();
    this.continueListeners.clear();
    this.listeners.clear();
  }

  createToolPorts(): DesktopToolPorts {
    return {
      isEnabled: () => this.readStoredSettings().enabled,
      listWindows: (sessionId) => this.listWindows(sessionId),
      inspectWindow: (hwnd, sessionId) => this.inspectWindow(hwnd, sessionId),
      actWindow: (input, sessionId) => this.actWindow({ ...input, sessionId }),
    };
  }
}
