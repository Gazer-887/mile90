import path from 'node:path';
import fs from 'node:fs/promises';
import { getLocale, subscribeLocale, t } from '../shared/i18n/index.js';
import type {
  AppSettings,
  AppUpdateApplyResult,
  AppUpdateStatus,
} from '../shared/desktop.js';
import {
  isNewerVersion,
  updateManifestSchema,
  verifyUpdateManifest,
  type UpdateManifest,
  type UpdateManifestVerificationReason,
} from '../shared/update-manifest.js';
import {
  downloadUpdateFile,
  UpdateDownloadError,
  verifyDownloadedFile,
} from './app-update-download.js';
import {
  AppUpdateInstallStateStore,
  createUpdateInstallState,
  updateInstallerFileName,
} from './app-update-install-state.js';

export { isNewerVersion } from '../shared/update-manifest.js';

export const PRODUCTION_UPDATE_SIGNER_PUBLIC_KEYS: readonly string[] = Object.freeze([]);

function getUnconfiguredUpdateMessage(): string {
  return t('main.updateUnconfigured');
}

export let UNCONFIGURED_UPDATE_MESSAGE = getUnconfiguredUpdateMessage();
subscribeLocale(() => {
  UNCONFIGURED_UPDATE_MESSAGE = getUnconfiguredUpdateMessage();
});

type UpdateMessage = () => string;
type InternalUpdateStatus = Omit<AppUpdateStatus, 'message'> & { message: UpdateMessage | null };

class UpdateError extends Error {
  constructor(readonly localize: UpdateMessage) {
    super(localize());
  }
}

function updateErrorMessage(error: unknown): UpdateMessage {
  if (error instanceof UpdateError) return error.localize;
  return () => (error instanceof Error ? error.message : String(error));
}

function downloadErrorMessage(error: unknown): UpdateMessage {
  if (error instanceof UpdateDownloadError) {
    if (error.code === 'http') {
      return () => t('main.updateDownloadHttpError', { status: error.status ?? 0 });
    }
    if (error.code === 'size' || error.code === 'hash') {
      return () => t('main.updateChecksumFailed');
    }
    if (error.code === 'cancelled') return () => '';
  }
  return updateErrorMessage(error);
}

function verificationStateFor(reason: UpdateManifestVerificationReason): 'verified' | 'untrusted' | 'invalid' {
  if (reason === 'verified') return 'verified';
  if (reason === 'untrusted-key' || reason === 'no-trusted-keys') return 'untrusted';
  return 'invalid';
}

export interface AppUpdaterOptions {
  currentVersion: string;
  downloadDir: string;
  getSettings: () => Pick<AppSettings, 'updateFeedUrl' | 'autoDownloadUpdate'>;
  getActiveTaskCount: () => number;
  signerPublicKeys?: readonly string[];
  installStateStore?: AppUpdateInstallStateStore;
  fetchImpl?: typeof globalThis.fetch;
  spawnInstaller?: (installerPath: string) => void | Promise<void>;
  quitApp?: () => void;
  now?: () => Date;
}

const MAX_FEED_BYTES = 64 * 1024;
const FEED_TIMEOUT_MS = 15_000;

function normalizeFeedUrl(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isAllowedFeedUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:' && !parsed.username && !parsed.password && !parsed.hash;
  } catch {
    return false;
  }
}

async function readFeedJson(response: Response, signal: AbortSignal): Promise<unknown> {
  if (!response.body) throw new UpdateError(() => t('main.updateManifestInvalid'));
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const cancelReader = () => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener('abort', cancelReader, { once: true });
  try {
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_FEED_BYTES) {
        throw new UpdateError(() => t('main.updateManifestInvalid'));
      }
      chunks.push(value);
    }
  } finally {
    signal.removeEventListener('abort', cancelReader);
    cancelReader();
    reader.releaseLock();
  }
  const text = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8');
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new UpdateError(() => t('main.updateManifestInvalid'));
  }
}

export class AppUpdater {
  private readonly currentVersion: string;
  private readonly downloadDir: string;
  private readonly getSettings: () => Pick<AppSettings, 'updateFeedUrl' | 'autoDownloadUpdate'>;
  private readonly getActiveTaskCount: () => number;
  private readonly signerPublicKeys: readonly string[];
  private readonly installStateStore: AppUpdateInstallStateStore;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly spawnInstaller?: (installerPath: string) => void | Promise<void>;
  private readonly quitApp?: () => void;
  private readonly now: () => Date;
  private readonly listeners = new Set<(status: AppUpdateStatus) => void>();

  private manifest: UpdateManifest | null = null;
  private downloadController: AbortController | null = null;
  private downloadTask: Promise<AppUpdateStatus> | null = null;
  private applying = false;
  private status: InternalUpdateStatus;

  constructor(options: AppUpdaterOptions) {
    this.currentVersion = options.currentVersion;
    this.downloadDir = options.downloadDir;
    this.getSettings = options.getSettings;
    this.getActiveTaskCount = options.getActiveTaskCount;
    this.signerPublicKeys = [...(options.signerPublicKeys ?? PRODUCTION_UPDATE_SIGNER_PUBLIC_KEYS)];
    this.installStateStore = options.installStateStore ?? new AppUpdateInstallStateStore(options.downloadDir);
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.spawnInstaller = options.spawnInstaller;
    this.quitApp = options.quitApp;
    this.now = options.now ?? (() => new Date());

    const initialFeedUrl = normalizeFeedUrl(this.getSettings().updateFeedUrl);
    this.status = {
      state: initialFeedUrl ? 'idle' : 'unconfigured',
      currentVersion: this.currentVersion,
      availableVersion: null,
      releaseNotes: null,
      downloadProgress: null,
      installerPath: null,
      sha256: null,
      feedUrl: initialFeedUrl,
      lastCheckedAt: null,
      message: initialFeedUrl ? null : getUnconfiguredUpdateMessage,
      signerKeyId: null,
      verificationState: null,
      canCancelDownload: false,
      installState: 'none',
    };
  }

  async initialize(): Promise<void> {
    const state = this.installStateStore.read();
    if (!state) return;
    const verification = await verifyUpdateManifest(state.manifest, this.signerPublicKeys);
    const compatible = verification.valid && state.manifest.platform === process.platform &&
      state.manifest.arch === process.arch && state.manifest.artifact === 'setup' &&
      !state.targetVersion.split('+', 1)[0].includes('-');
    if (compatible && state.targetVersion === this.currentVersion) {
      this.clearInstallState();
      this.status = {
        ...this.status,
        installState: 'completed',
        message: () => getLocale() === 'en-US'
          ? `Update to ${state.targetVersion} completed.` : `已更新到 ${state.targetVersion}。`,
      };
      this.emit();
      return;
    }

    const installerPath = this.installStateStore.installerPath(state);
    if (!compatible || !isNewerVersion(state.targetVersion, this.currentVersion) ||
      !await this.verifyInstaller(installerPath, state.manifest)) {
      this.clearInstallState();
      this.status = {
        ...this.status,
        state: 'error',
        installerPath: null,
        message: () => getLocale() === 'en-US'
          ? 'The previous update handoff is no longer valid. Please check again.'
          : '上次更新交接已失效，请重新检查更新。',
        installState: 'interrupted',
        canCancelDownload: false,
      };
      this.emit();
      return;
    }

    this.manifest = state.manifest;
    this.status = {
      ...this.status,
      state: 'downloaded',
      availableVersion: state.targetVersion,
      releaseNotes: state.manifest.releaseNotes,
      downloadProgress: 100,
      installerPath,
      sha256: state.sha256,
      message: () => getLocale() === 'en-US'
        ? `Update to ${state.targetVersion} was not completed. You can retry.`
        : `上次更新到 ${state.targetVersion} 未完成，可以重试。`,
      signerKeyId: state.manifest.keyId,
      verificationState: 'verified',
      canCancelDownload: false,
      installState: 'interrupted',
    };
    this.emit();
  }

  private clearInstallState(): void {
    try {
      this.installStateStore.clear();
    } catch (error) {
      console.warn('[updater] 无法清理安装交接状态', error instanceof Error ? error.name : typeof error);
    }
  }

  private async verifyInstaller(installerPath: string, manifest: UpdateManifest): Promise<boolean> {
    try {
      if (!(await fs.lstat(this.downloadDir)).isDirectory() || !(await fs.lstat(installerPath)).isFile()) return false;
      return verifyDownloadedFile(installerPath, manifest.size, manifest.sha256);
    } catch {
      return false;
    }
  }

  onStatusChange(listener: (status: AppUpdateStatus) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  notifyLocaleChanged(): void {
    this.emit();
  }

  private emit(): AppUpdateStatus {
    const snapshot = this.statusSnapshot();
    for (const listener of this.listeners) {
      try {
        listener(snapshot);
      } catch {
        // 单个监听器报错不影响后续分发。
      }
    }
    return snapshot;
  }

  getStatus(): AppUpdateStatus {
    const feedUrl = normalizeFeedUrl(this.getSettings().updateFeedUrl);
    if (this.status.feedUrl !== feedUrl && this.status.state !== 'checking' &&
      !this.downloadController && this.status.installState !== 'pending') {
      if (this.status.state === 'downloaded' && this.status.installState === 'interrupted') {
        this.status = { ...this.status, feedUrl };
      } else {
        this.resetFeed(feedUrl);
      }
    }
    return this.statusSnapshot();
  }

  private resetFeed(feedUrl: string | null): void {
    this.manifest = null;
    this.status = {
      ...this.status,
      state: feedUrl ? 'idle' : 'unconfigured',
      availableVersion: null,
      releaseNotes: null,
      downloadProgress: null,
      installerPath: null,
      sha256: null,
      feedUrl,
      lastCheckedAt: null,
      message: feedUrl ? null : getUnconfiguredUpdateMessage,
      signerKeyId: null,
      verificationState: null,
      canCancelDownload: false,
      installState: 'none',
    };
  }

  private statusSnapshot(): AppUpdateStatus {
    return { ...this.status, message: this.status.message?.() ?? null };
  }

  async checkForUpdates(): Promise<AppUpdateStatus> {
    if (this.status.state === 'checking' || this.downloadController || this.applying ||
      this.status.installState === 'pending') return this.statusSnapshot();
    const settings = this.getSettings();
    const feedUrl = normalizeFeedUrl(settings.updateFeedUrl);
    if (!feedUrl && this.status.installState !== 'none') return this.getStatus();
    const preservedMessage = this.status.installState === 'interrupted' ? this.status.message : null;
    let preserved: { manifest: UpdateManifest; installerPath: string } | null = null;
    if (feedUrl && this.status.feedUrl === feedUrl && this.status.state === 'downloaded' &&
      this.status.installerPath && this.manifest) {
      const { installerPath } = this.status;
      const manifest = this.manifest;
      this.status = { ...this.status, state: 'checking', message: () => t('main.updateChecking') };
      this.emit();
      if (await this.verifyInstaller(installerPath, manifest)) preserved = { manifest, installerPath };
      if (this.refreshChangedFeed(feedUrl)) return this.emit();
    }
    const restorePreserved = (): boolean => {
      if (!preserved) return false;
      const kept = preserved;
      this.manifest = kept.manifest;
      this.status = {
        ...this.status,
        state: 'downloaded',
        availableVersion: kept.manifest.version,
        releaseNotes: kept.manifest.releaseNotes,
        downloadProgress: 100,
        installerPath: kept.installerPath,
        sha256: kept.manifest.sha256,
        feedUrl,
        message: preservedMessage ?? (() => t('main.updateDownloaded', { version: kept.manifest.version })),
        signerKeyId: kept.manifest.keyId,
        verificationState: 'verified',
        canCancelDownload: false,
      };
      this.emit();
      return true;
    };
    if (!preserved) this.resetFeed(feedUrl);
    if (!feedUrl) return this.emit();

    if (!isAllowedFeedUrl(feedUrl)) {
      this.status = {
        ...this.status,
        state: 'error',
        feedUrl,
        lastCheckedAt: this.now().toISOString(),
        message: () => t('main.updateFeedInvalid'),
      };
      return this.emit();
    }
    if (this.signerPublicKeys.length === 0) {
      this.status = {
        ...this.status,
        state: 'error',
        feedUrl,
        lastCheckedAt: this.now().toISOString(),
        message: () => getLocale() === 'en-US'
          ? 'No trusted update signer is configured.' : '未配置可信的更新签发者。',
        signerKeyId: null,
        verificationState: 'untrusted',
        canCancelDownload: false,
      };
      return this.emit();
    }

    this.status = {
      ...this.status,
      state: 'checking',
      feedUrl,
      message: () => t('main.updateChecking'),
      canCancelDownload: false,
    };
    this.emit();

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FEED_TIMEOUT_MS);
    try {
      const response = await this.fetchImpl(feedUrl, {
        signal: controller.signal,
        redirect: 'manual',
        headers: { Accept: 'application/json' },
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        throw new UpdateError(() => t('main.updateCheckHttpError', { status: response.status }));
      }
      const rawJson = await readFeedJson(response, controller.signal);
      const verification = await verifyUpdateManifest(rawJson, this.signerPublicKeys);
      controller.signal.throwIfAborted();
      if (this.refreshChangedFeed(feedUrl)) return this.emit();
      if (!verification.valid) {
        if (restorePreserved()) return this.statusSnapshot();
        this.status = {
          ...this.status,
          state: 'error',
          feedUrl,
          lastCheckedAt: this.now().toISOString(),
          message: () => t('main.updateManifestInvalid'),
          signerKeyId: null,
          verificationState: verificationStateFor(verification.reason),
          canCancelDownload: false,
        };
        return this.emit();
      }
      const manifest = updateManifestSchema.parse(rawJson);
      if (manifest.platform !== 'win32' || manifest.platform !== process.platform ||
        manifest.arch !== process.arch || manifest.artifact !== 'setup') {
        if (restorePreserved()) return this.statusSnapshot();
        this.status = {
          ...this.status,
          state: 'error',
          feedUrl,
          lastCheckedAt: this.now().toISOString(),
          message: () => t('main.updateManifestInvalid'),
          signerKeyId: null,
          verificationState: 'invalid',
          canCancelDownload: false,
        };
        return this.emit();
      }
      const checkedAt = this.now().toISOString();
      if (preserved && preserved.manifest.version === manifest.version &&
        preserved.manifest.size === manifest.size && preserved.manifest.sha256 === manifest.sha256) {
        restorePreserved();
        return this.statusSnapshot();
      }
      if (manifest.version.split('+', 1)[0].includes('-') || !isNewerVersion(manifest.version, this.currentVersion)) {
        if (restorePreserved()) return this.statusSnapshot();
        this.status = {
          ...this.status,
          state: 'up-to-date',
          availableVersion: null,
          releaseNotes: null,
          downloadProgress: null,
          installerPath: null,
          sha256: null,
          feedUrl,
          lastCheckedAt: checkedAt,
          message: () => t('main.updateUpToDate', { version: this.currentVersion }),
          signerKeyId: manifest.keyId,
          verificationState: 'verified',
          canCancelDownload: false,
        };
        return this.emit();
      }

      this.manifest = manifest;
      this.status = {
        ...this.status,
        state: 'available',
        availableVersion: manifest.version,
        releaseNotes: manifest.releaseNotes,
        downloadProgress: null,
        installerPath: null,
        sha256: manifest.sha256,
        feedUrl,
        lastCheckedAt: checkedAt,
        message: () => t('main.updateAvailable', { version: manifest.version }),
        signerKeyId: manifest.keyId,
        verificationState: 'verified',
        canCancelDownload: false,
        installState: 'none',
      };
      const emitted = this.emit();
      if (settings.autoDownloadUpdate) return this.downloadUpdate();
      return emitted;
    } catch (error) {
      if (this.refreshChangedFeed(feedUrl)) return this.emit();
      if (restorePreserved()) return this.statusSnapshot();
      this.status = {
        ...this.status,
        state: 'error',
        feedUrl,
        lastCheckedAt: this.now().toISOString(),
        message: controller.signal.aborted
          ? () => getLocale() === 'en-US' ? 'Update check timed out (15 seconds).' : '检查更新超时（15 秒）。'
          : updateErrorMessage(error),
        canCancelDownload: false,
      };
      return this.emit();
    } finally {
      clearTimeout(timer);
    }
  }

  private refreshChangedFeed(expectedFeed: string): boolean {
    const feedUrl = normalizeFeedUrl(this.getSettings().updateFeedUrl);
    if (feedUrl === expectedFeed) return false;
    this.resetFeed(feedUrl);
    return true;
  }

  async downloadUpdate(): Promise<AppUpdateStatus> {
    if (this.status.state === 'checking' || this.downloadController || this.applying ||
      this.status.installState === 'pending') return this.statusSnapshot();
    const feedUrl = normalizeFeedUrl(this.getSettings().updateFeedUrl);
    if (this.status.feedUrl !== feedUrl) this.resetFeed(feedUrl);
    if (!feedUrl) return this.emit();
    if (!this.manifest) {
      this.status = {
        ...this.status,
        state: 'error',
        feedUrl,
        message: () => t('main.updateNothingToDownload'),
        canCancelDownload: false,
      };
      return this.emit();
    }

    const manifest = this.manifest;
    const version = manifest.version;
    const controller = new AbortController();
    this.downloadController = controller;
    this.status = {
      ...this.status,
      state: 'downloading',
      downloadProgress: 0,
      installerPath: null,
      feedUrl,
      message: () => t('main.updateDownloading', { version }),
      canCancelDownload: true,
    };
    const task = this.performDownload(feedUrl, manifest, controller).finally(() => {
      this.downloadController = null;
      this.downloadTask = null;
    });
    this.downloadTask = task;
    this.emit();
    return task;
  }

  private async performDownload(feedUrl: string, manifest: UpdateManifest, controller: AbortController): Promise<AppUpdateStatus> {
    const version = manifest.version;
    const targetPath = path.join(this.downloadDir, updateInstallerFileName(version));
    try {
      const directory = await fs.lstat(this.downloadDir).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        return null;
      });
      if (directory && !directory.isDirectory()) {
        throw new UpdateError(() => getLocale() === 'en-US'
          ? 'The update download directory is invalid.'
          : '更新下载目录无效。');
      }
      const cached = directory && await this.verifyInstaller(targetPath, manifest);
      if (this.refreshChangedFeed(feedUrl)) return this.emit();
      if (controller.signal.aborted) throw new UpdateDownloadError('cancelled', '下载已取消');
      const installerPath = cached ? targetPath : (await downloadUpdateFile({
        url: manifest.url,
        expectedSize: manifest.size,
        expectedSha256: manifest.sha256,
        targetPath,
        fetchImpl: this.fetchImpl,
        signal: controller.signal,
        onProgress: (downloadedBytes, totalBytes) => {
          const progress = totalBytes > 0 ? Math.floor((downloadedBytes / totalBytes) * 100) : 0;
          if (progress >= 100 || progress === this.status.downloadProgress) return;
          this.status = { ...this.status, downloadProgress: progress };
          this.emit();
        },
      })).path;
      if (this.refreshChangedFeed(feedUrl)) return this.emit();
      this.status = {
        ...this.status,
        state: 'downloaded',
        downloadProgress: 100,
        installerPath,
        feedUrl,
        message: () => t('main.updateDownloaded', { version }),
        canCancelDownload: false,
      };
      return this.emit();
    } catch (error) {
      if (this.refreshChangedFeed(feedUrl)) return this.emit();
      const cancelled = error instanceof UpdateDownloadError && error.code === 'cancelled';
      this.status = {
        ...this.status,
        state: cancelled ? 'cancelled' : 'error',
        downloadProgress: null,
        installerPath: null,
        feedUrl,
        message: cancelled
          ? () => getLocale() === 'en-US' ? 'The update download was cancelled.' : '已取消下载更新。'
          : downloadErrorMessage(error),
        canCancelDownload: false,
      };
      return this.emit();
    }
  }

  async cancelDownload(): Promise<AppUpdateStatus> {
    const task = this.downloadTask;
    if (this.status.state === 'downloading' && this.status.canCancelDownload) {
      this.downloadController?.abort();
      this.status = {
        ...this.status,
        canCancelDownload: false,
      };
      this.emit();
    }
    return task ?? this.statusSnapshot();
  }

  async applyUpdate(input?: { force?: boolean }): Promise<AppUpdateApplyResult> {
    if (this.applying || this.status.state === 'installing' || this.status.state === 'restart-required') {
      return {
        started: false,
        blockedReason: 'installing',
        activeTaskCount: Math.max(0, this.getActiveTaskCount()),
        message: getLocale() === 'en-US' ? 'An update handoff is already in progress.' : '更新安装交接正在进行中。',
      };
    }
    const { feedUrl, state, installerPath } = this.getStatus();
    const manifest = this.manifest;
    if (!feedUrl && !(state === 'downloaded' && installerPath && manifest)) {
      return {
        started: false,
        blockedReason: 'unconfigured',
        activeTaskCount: 0,
        message: getUnconfiguredUpdateMessage(),
      };
    }
    const missingInstaller: AppUpdateApplyResult = {
      started: false,
      blockedReason: 'not-downloaded',
      activeTaskCount: 0,
      message: t('main.updateMissingInstaller'),
    };
    if (state !== 'downloaded' || !installerPath || !manifest) return missingInstaller;

    this.applying = true;
    try {
      const activeTaskCount = Math.max(0, this.getActiveTaskCount());
      if (activeTaskCount > 0 && !input?.force) {
        return {
          started: false,
          blockedReason: 'busy',
          activeTaskCount,
          message: t('main.updateBusy', { count: activeTaskCount }),
        };
      }
      const valid = await this.verifyInstaller(installerPath, manifest);
      const current = this.getStatus();
      if (current.state !== 'downloaded' || current.installerPath !== installerPath || this.manifest !== manifest) {
        return missingInstaller;
      }
      if (!valid) {
        this.clearInstallState();
        const message = () => getLocale() === 'en-US'
          ? 'The downloaded installer failed verification.' : '已下载的安装包未通过完整性校验。';
        this.status = {
          ...this.status,
          state: 'error',
          downloadProgress: null,
          installerPath: null,
          message,
          canCancelDownload: false,
          installState: 'interrupted',
        };
        this.emit();
        return { ...missingInstaller, message: message() };
      }

      // 哈希校验期间也可能启动新任务，交接前重新确认。
      const currentActiveTaskCount = Math.max(0, this.getActiveTaskCount());
      if (currentActiveTaskCount > 0 && !input?.force) {
        return {
          started: false,
          blockedReason: 'busy',
          activeTaskCount: currentActiveTaskCount,
          message: t('main.updateBusy', { count: currentActiveTaskCount }),
        };
      }
      if (!this.spawnInstaller) {
        return {
          started: false,
          blockedReason: 'cancelled',
          activeTaskCount: currentActiveTaskCount,
          message: t('main.updateLauncherUnavailable'),
        };
      }

      const launchedAt = this.now().toISOString();
      const pending = createUpdateInstallState({
        manifest,
        installerPath,
        downloadDir: this.downloadDir,
        phase: 'launching',
        launchedAt,
      });
      try {
        this.installStateStore.write(pending);
        this.status = {
          ...this.status,
          state: 'installing',
          message: () => t('main.updateLaunching'),
          canCancelDownload: false,
          installState: 'pending',
        };
        this.emit();
        await this.spawnInstaller(installerPath);
      } catch {
        this.clearInstallState();
        const message = () => getLocale() === 'en-US'
          ? 'The installer could not be started. Please try again.'
          : '无法启动更新安装程序，请重试。';
        this.status = {
          ...this.status,
          state: 'downloaded',
          message,
          canCancelDownload: false,
          installState: 'interrupted',
        };
        this.emit();
        return { started: false, blockedReason: 'launch-failed', activeTaskCount: currentActiveTaskCount, message: message() };
      }

      try {
        this.installStateStore.write({ ...pending, phase: 'launched' });
      } catch (error) {
        // 子进程已启动，保留 launching 供下次启动按实际版本恢复。
        console.warn('[updater] 无法写入安装器启动回执', error instanceof Error ? error.name : typeof error);
      }
      const message = () => getLocale() === 'en-US'
        ? 'The installer has started. The app will now close to finish the update.'
        : '安装程序已启动，应用即将退出以完成更新。';
      this.status = {
        ...this.status,
        state: 'restart-required',
        message,
        installState: 'pending',
      };
      this.emit();
      this.quitApp?.();
      return {
        started: true,
        blockedReason: null,
        activeTaskCount: currentActiveTaskCount,
        message: message(),
      };
    } finally {
      this.applying = false;
    }
  }
}
