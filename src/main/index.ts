import { app, protocol } from 'electron';
import type { resolveHostDataLayout } from '../host/data-dir.js';
import { redactCrashText, writeCrashLogEntry } from './crash-log-writer.js';
import {
  getCliArgValue, initializeEarlyDesktopDataDir, resolveRejectedStartupDataDirs,
  appendSafeStartupDiagnosticLog,
} from './startup-data-dir.js';
import { t, translate } from '../shared/i18n/index.js';
import { startDesktopLifecycle } from './desktop-lifecycle.js';

let crashLogBaseDir: string | null = null;

process.on('uncaughtException', (err) => {
  const detail = err instanceof Error ? err.stack || err.message : String(err);
  writeCrashLogEntry(crashLogBaseDir, 'uncaughtException', err);
  console.error('[main]', t('main.logUncaughtException'), redactCrashText(detail));
  app.exit(1);
});

process.on('unhandledRejection', (reason) => {
  const detail = reason instanceof Error ? reason.stack || reason.message : String(reason);
  writeCrashLogEntry(crashLogBaseDir, 'unhandledRejection', reason);
  console.error('[main]', t('main.logUnhandledRejection'), redactCrashText(detail));
});

const isTestMode =
  process.argv.includes('--test-mode') ||
  process.env.JIUSHILILU_TEST_MODE === '1';

const explicitDataDir = getCliArgValue('--data-dir');

/**
 * 视频壁纸协议：`jiushililu-wallpaper://video/<token>` 只服务设置里登记过的那一个
 * 本地视频文件。路径只留在主进程，渲染层拿不到真实路径，也无法用它读任意文件。
 */
const wallpaperVideoFiles = new Map<string, string>();
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'jiushililu-wallpaper',
    privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true },
  },
  {
    scheme: 'jiushililu-media',
    privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true },
  },
]);

let earlyLayout: ReturnType<typeof resolveHostDataLayout> | null = null;
try {
  earlyLayout = initializeEarlyDesktopDataDir({
    env: process.env,
    explicitDataDir,
    testMode: isTestMode,
    setUserDataPath: (dir) => app.setPath('userData', dir),
  });
  crashLogBaseDir = earlyLayout.baseDataDir;
} catch (err) {
  const errDetail = err instanceof Error ? err.stack || err.message : String(err);
  const rejectMsg = `[main] ${t('main.logDataDirectoryRejected')} ${err instanceof Error ? err.message : String(err)}`;
  console.error(
    '[main]', t('main.logDataDirectoryRejected'),
    err instanceof Error ? err.message : String(err),
  );
  appendSafeStartupDiagnosticLog(
    `[${new Date().toISOString()}] ${rejectMsg} (${redactCrashText(errDetail)})`,
    {
      rejectedDataDirs: resolveRejectedStartupDataDirs(err, {
        env: process.env,
        explicitDataDir,
      }),
    },
  );
  app.exit(1);
}

let gotSingleInstanceLock = true;
if (!isTestMode) {
  gotSingleInstanceLock = app.requestSingleInstanceLock();
  if (!gotSingleInstanceLock) {
    app.quit();
  }
}

// Electron 应用名用于宿主身份。窗口显示标题由当前语言单独控制。
app.setName(translate('zh-CN', 'common.brandName'));
if (process.platform === 'win32') {
  // 安装版与打包配置 appId 一致（开始菜单快捷方式带同一 id）；开发态 / 便携版没有这个快捷方式，用可执行文件路径
  const isPortable = Boolean(process.env.PORTABLE_EXECUTABLE_DIR);
  app.setAppUserModelId(app.isPackaged && !isPortable ? 'com.jiushililu.desktop' : process.execPath);
}

startDesktopLifecycle(isTestMode, explicitDataDir, earlyLayout, gotSingleInstanceLock, crashLogBaseDir, wallpaperVideoFiles);

export {
  redactCrashText,
  formatCrashLogEntry,
  POSIX_CRASH_LOG_PY,
  writeCrashLogEntry,
  appendRuntimeDiagnosticLog,
} from './crash-log-writer.js';

export {
  APP_DATA_MARKER_SCHEMA_VERSION,
  APP_DATA_ALLOWED_SUBDIRS,
  writeAppDataMarker,
  recordAppOwnedEntries,
  initializeEarlyDesktopDataDir,
  resolveRejectedStartupDataDirs,
  POSIX_DIAG_LOG_PY,
  appendSafeStartupDiagnosticLog,
} from './startup-data-dir.js';

export {
  createMediaServerPathGuard,
  resolveIconCandidatePaths,
  resolveNotificationIconCandidatePaths,
  MEDIA_GRANT_WINDOW_MS,
  type ScopedMediaPermissionWebContents,
  type ScopedMediaPermissionOptions,
  type ScopedMediaPermissionController,
  createScopedMediaPermissionController,
  registerScopedMediaPermissionHandlers,
} from './window-security-and-icons.js';
