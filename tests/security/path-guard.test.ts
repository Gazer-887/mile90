import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, test } from 'vitest';
import { isCoreError } from '../../src/core/errors.js';
import { resolveAppDataSubdirs } from '../../src/core/paths.js';
import {
  WINDOWS_FS_SECURITY_LIMITATIONS,
  computeContentSha256,
  disposeWin32HandleWorker,
  evaluatePath,
  normalizeWindowsPosixDrivePath,
  safeReadFileWithHandle,
  safeWriteFileWithHandle,
  type PathPolicyConfig,
} from '../../src/core/security/index.js';
import { createIsolatedTestContext } from '../core/test-helpers.js';

afterAll(() => {
  disposeWin32HandleWorker();
});

function cleanupRoot(rootDir: string): void {
  fs.rmSync(rootDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
}

test('PathGuard 拦截 Windows 危险路径语法、Junction、硬链接、8.3 别名与越界遍历', () => {
  const ctx = createIsolatedTestContext('jsll-pg-sec-');
  try {
    const ws = ctx.workspaceDir;
    const outside = path.join(ctx.rootDir, 'outside');
    const sub = path.join(ws, 'src');
    fs.mkdirSync(sub, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });

    const normalFile = path.join(sub, 'Index.ts');
    const outsideSecret = path.join(outside, 'secret.txt');
    fs.writeFileSync(normalFile, 'export const v = 1;\n', 'utf8');
    fs.writeFileSync(outsideSecret, 'OUTSIDE_SECRET\n', 'utf8');

    // 1. 合法相对路径与大小写、混合分隔符
    const okRel = evaluatePath('src/Index.ts', ws);
    assert.equal(okRel.ok, true);
    assert.equal(okRel.isCrossWorkspace, false);

    const okCaseMixed = evaluatePath('SRC\\index.ts', ws);
    assert.equal(okCaseMixed.ok, true);
    assert.equal(okCaseMixed.canonicalRealPath?.endsWith('Index.ts'), true);

    // 2. .. 越界（标记为跨工作区，而非工作区内）
    const cross = evaluatePath('src/../../outside/secret.txt', ws);
    assert.equal(cross.ok, true);
    assert.equal(cross.isCrossWorkspace, true);

    // 3. Junction 拒绝（工作区内指向工作区外，及工作区内指向工作区内均拒绝）
    const juncOut = path.join(ws, 'junc-out');
    fs.symlinkSync(outside, juncOut, 'junction');
    const evalJuncOut = evaluatePath('junc-out/secret.txt', ws);
    assert.equal(evalJuncOut.ok, false);
    assert.equal(evalJuncOut.reason, 'symlink_or_junction_detected');

    const juncIn = path.join(ws, 'junc-in');
    fs.symlinkSync(sub, juncIn, 'junction');
    const evalJuncIn = evaluatePath('junc-in/Index.ts', ws);
    assert.equal(evalJuncIn.ok, false);
    assert.equal(evalJuncIn.reason, 'symlink_or_junction_detected');

    // 4. 硬链接拒绝（nlink > 1）
    const hardlinkPath = path.join(sub, 'hardlink.txt');
    fs.linkSync(outsideSecret, hardlinkPath);
    const evalHardlink = evaluatePath('src/hardlink.txt', ws);
    assert.equal(evalHardlink.ok, false);
    assert.equal(evalHardlink.reason, 'hardlink_not_allowed');

    // 5. 危险语法全覆盖
    const dangerousInputs = [
      '',
      'src/a\0b.txt',
      ' src/Index.ts',
      'src/Index.ts ',
      '\\\\?\\C:\\Windows\\win.ini',
      '\\\\.\\PhysicalDrive0',
      '//?/C:/Windows/win.ini',
      '\\\\127.0.0.1\\c$\\test.txt',
      '//server/share/test.txt',
      'C:relative.txt',
      'src/Index.ts:ads_stream',
      'CON',
      'src/NUL.txt',
      'src/com1.ts',
      'LPT9',
      'src/foo.',
      'src/foo ',
      'src/.../a.txt',
    ];
    for (const bad of dangerousInputs) {
      const ev = evaluatePath(bad, ws);
      assert.equal(ev.ok, false, `预期拒绝危险路径：${JSON.stringify(bad)}`);
    }

    // 6. 8.3 别名漂移检测（在当前系统支持时验证真实短名，至少验证真实短名样例）
    if (fs.existsSync('C:\\PROGRA~1')) {
      const evShort = evaluatePath('C:\\PROGRA~1', ws);
      assert.equal(evShort.ok, false);
      assert.equal(evShort.reason, 'short_name_or_reparse_alias_mismatch');
    }
  } finally {
    cleanupRoot(ctx.rootDir);
  }
});

test('PathGuard 精确区分受保护路径与 default-workspace，不一刀封整个 dataRoot', () => {
  const ctx = createIsolatedTestContext('jsll-pg-prot-');
  try {
    const layout = resolveAppDataSubdirs(path.join(ctx.rootDir, 'app-data'));
    const vaultDir = path.join(ctx.rootDir, 'synthetic-vault');
    fs.mkdirSync(layout.storageDir, { recursive: true });
    fs.mkdirSync(layout.defaultWorkspaceDir, { recursive: true });
    fs.mkdirSync(layout.logsDir, { recursive: true });
    fs.mkdirSync(vaultDir, { recursive: true });
    fs.mkdirSync(path.join(layout.defaultWorkspaceDir, '.git'), { recursive: true });

    const dbPath = path.join(layout.storageDir, 'jiushililu.db');
    fs.writeFileSync(dbPath, '', 'utf8');
    fs.writeFileSync(`${dbPath}-wal`, '', 'utf8');
    fs.writeFileSync(`${dbPath}-shm`, '', 'utf8');
    fs.writeFileSync(layout.configPath, '{}', 'utf8');
    fs.writeFileSync(path.join(layout.logsDir, 'audit.log'), '', 'utf8');
    fs.writeFileSync(path.join(vaultDir, 'keys.env'), 'FAKE=1\n', 'utf8');
    fs.writeFileSync(path.join(layout.defaultWorkspaceDir, 'hello.ts'), 'export {}\n', 'utf8');
    fs.writeFileSync(path.join(layout.defaultWorkspaceDir, '.env.local'), 'A=1\n', 'utf8');
    fs.writeFileSync(path.join(layout.defaultWorkspaceDir, 'private.pem'), 'KEY\n', 'utf8');

    const policy: PathPolicyConfig = {
      storageDir: layout.storageDir,
      dbPath,
      logsDir: layout.logsDir,
      configPath: layout.configPath,
      vaultPaths: [vaultDir],
    };

    // default-workspace 内普通文件必须放行且非受保护、非硬边界
    const normalEv = evaluatePath('hello.ts', layout.defaultWorkspaceDir, policy);
    assert.equal(normalEv.ok, true);
    assert.equal(normalEv.isCrossWorkspace, false);
    assert.equal(normalEv.isProtectedPath, false);
    assert.equal(normalEv.isHardHostBoundary, false);

    // 宿主机硬边界 / 应用自身数据目录：isProtectedPath=true 且 isHardHostBoundary=true
    const hardBoundaryTargets = [
      layout.storageDir,
      dbPath,
      `${dbPath}-wal`,
      `${dbPath}-shm`,
      layout.logsDir,
      path.join(layout.logsDir, 'audit.log'),
      layout.configPath,
    ];
    for (const p of hardBoundaryTargets) {
      const ev = evaluatePath(p, layout.defaultWorkspaceDir, policy);
      assert.equal(ev.isProtectedPath, true, `预期识别为受保护路径：${p}`);
      assert.equal(ev.isHardHostBoundary, true, `预期识别为宿主机/应用硬边界：${p}`);
    }

    // 项目内开发文件（.git / .env* / .db / .pem）：仍标记 isProtectedPath=true，但 isHardHostBoundary=false
    const projectDevTargets = [
      path.join(layout.defaultWorkspaceDir, '.git', 'HEAD'),
      path.join(layout.defaultWorkspaceDir, '.env.local'),
      path.join(layout.defaultWorkspaceDir, 'private.pem'),
      path.join(layout.defaultWorkspaceDir, 'dev.sqlite'),
    ];
    for (const p of projectDevTargets) {
      const ev = evaluatePath(p, layout.defaultWorkspaceDir, policy);
      assert.equal(ev.isProtectedPath, true, `预期识别为受保护路径：${p}`);
      assert.equal(ev.isHardHostBoundary, false, `项目内开发文件不应标为硬边界：${p}`);
    }

    assert.equal(
      evaluatePath(path.join(path.dirname(layout.configPath), '..', 'outside', 'id_rsa'), layout.defaultWorkspaceDir, policy).isProtectedPath,
      true,
    );

    const vaultEv = evaluatePath(path.join(vaultDir, 'keys.env'), layout.defaultWorkspaceDir, policy);
    assert.equal(vaultEv.isProtectedPath, true);
    assert.equal(vaultEv.isVaultPath, true);
    assert.equal(vaultEv.isHardHostBoundary, true);
  } finally {
    cleanupRoot(ctx.rootDir);
  }
});

test('PathGuard 覆盖主目录常见凭证目录与文件级敏感规则，且不误伤工作区同名目录', () => {
  const ctx = createIsolatedTestContext('jsll-pg-cred-');
  try {
    const layout = resolveAppDataSubdirs(path.join(ctx.rootDir, 'app-data'));
    const ws = layout.defaultWorkspaceDir;
    fs.mkdirSync(ws, { recursive: true });

    const home = os.homedir();
    const policy: PathPolicyConfig = {
      storageDir: layout.storageDir,
      dbPath: path.join(layout.storageDir, 'jiushililu.db'),
      logsDir: layout.logsDir,
      configPath: layout.configPath,
    };

    // 1. 主目录下的常见凭证目录：目录本身与其下任意路径都必须识别为受保护
    const credentialDirs = [
      ['.aws', '~/.aws'],
      ['.kube', '~/.kube'],
      ['.docker', '~/.docker'],
      ['.gnupg', '~/.gnupg'],
      ['.azure', '~/.azure'],
      [path.join('.config', 'gh'), '~/.config/gh'],
      [path.join('.config', 'gcloud'), '~/.config/gcloud'],
      [path.join('.config', 'containers'), '~/.config/containers'],
    ] as const;
    for (const [rel, label] of credentialDirs) {
      const dirPath = path.join(home, rel);
      for (const target of [dirPath, path.join(dirPath, 'credentials-like-file')]) {
        const ev = evaluatePath(target, ws, policy);
        assert.equal(ev.isProtectedPath, true, `预期识别为受保护凭证目录：${label}`);
        assert.equal(ev.isVaultPath, false);
        assert.ok(
          ev.protectedReason?.includes(label),
          `受保护原因需写明命中的目录：${label} -> ${String(ev.protectedReason)}`,
        );
      }
    }

    // 2. 文件级规则：主目录（不落盘，仅按规范路径判定）与工作区内均生效
    const sensitiveFileNames = ['.netrc', '.git-credentials', '.npmrc', '.pypirc', '.env'];
    for (const name of sensitiveFileNames) {
      const homeEv = evaluatePath(path.join(home, name), ws, policy);
      assert.equal(homeEv.isProtectedPath, true, `预期保护主目录下的 ${name}`);
    }
    for (const name of sensitiveFileNames) {
      const localPath = path.join(ws, name);
      fs.writeFileSync(localPath, 'PLACEHOLDER=1\n', 'utf8');
      const ev = evaluatePath(name, ws, policy);
      assert.equal(ev.isProtectedPath, true, `预期保护工作区内的 ${name}`);
    }
    assert.equal(evaluatePath(path.join(home, '.ssh', 'id_rsa'), ws, policy).isProtectedPath, true);

    // 3. 策略开关：默认保护；显式关闭后恢复原有行为，且开关互不牵连
    const credDirsOff: PathPolicyConfig = { ...policy, protectUserCredentialDirs: false };
    assert.equal(
      evaluatePath(path.join(home, '.kube', 'config'), ws, credDirsOff).isProtectedPath,
      false,
    );
    const sshOff: PathPolicyConfig = { ...policy, protectUserSsh: false };
    assert.equal(
      evaluatePath(path.join(home, '.ssh', 'config'), ws, sshOff).isProtectedPath,
      false,
    );
    assert.equal(
      evaluatePath(path.join(home, '.aws', 'credentials'), ws, sshOff).isProtectedPath,
      true,
      '关闭 ~/.ssh 保护不得连带放开其它凭证目录',
    );

    // 4. 不误伤：工作区内同名目录、普通文件与工作区根本身不得被判为受保护
    fs.mkdirSync(path.join(ws, '.aws'), { recursive: true });
    fs.writeFileSync(path.join(ws, '.aws', 'credentials'), 'project-local\n', 'utf8');
    fs.mkdirSync(path.join(ws, '.config', 'gcloud'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'plain.ts'), 'export {};\n', 'utf8');

    const localAws = evaluatePath(path.join('.aws', 'credentials'), ws, policy);
    assert.equal(localAws.ok, true);
    assert.equal(localAws.isProtectedPath, false, '项目内同名 .aws 目录不得被误伤');

    const localGcloud = evaluatePath(path.join('.config', 'gcloud', 'active.json'), ws, policy);
    assert.equal(localGcloud.isProtectedPath, false, '项目内同名 .config/gcloud 不得被误伤');

    const plainEv = evaluatePath('plain.ts', ws, policy);
    assert.equal(plainEv.ok, true);
    assert.equal(plainEv.isProtectedPath, false);

    const rootEv = evaluatePath('.', ws, policy);
    assert.equal(rootEv.ok, true);
    assert.equal(rootEv.isProtectedPath, false, '默认工作区根本身不得被新增规则误伤');
  } finally {
    cleanupRoot(ctx.rootDir);
  }
});

test('Win32 内核句柄锁：同句柄校验读/写、beforeHash 校验、排他锁与并发祖先重命名拦截', async () => {
  const ctx = createIsolatedTestContext('jsll-pg-w32-');
  try {
    const ws = ctx.workspaceDir;
    const sub = path.join(ws, 'locked-sub');
    fs.mkdirSync(sub, { recursive: true });
    const filePath = path.join(sub, 'data.txt');
    const v1 = 'line1\nline2\n';
    fs.writeFileSync(filePath, v1, 'utf8');

    // 1. 安全读取
    const ev1 = evaluatePath('locked-sub/data.txt', ws);
    const readRes = await safeReadFileWithHandle(ev1);
    assert.equal(readRes.buffer.toString('utf8'), v1);
    assert.equal(readRes.sha256, computeContentSha256(v1));

    // 2. beforeHash 不匹配时拒绝写入且磁盘零改动
    await assert.rejects(
      () =>
        safeWriteFileWithHandle(ev1, Buffer.from('tampered', 'utf8'), {
          expectedBeforeHash: 'wrong_hash',
        }),
      (err) => isCoreError(err) && err.code === 'APPROVAL_MISMATCH',
    );
    assert.equal(fs.readFileSync(filePath, 'utf8'), v1);

    // 3. 外部持有打开句柄时，dwShareMode=0 排他写必须被拒绝（SHARING_VIOLATION）
    const extFd = fs.openSync(filePath, 'r+');
    try {
      await assert.rejects(
        () =>
          safeWriteFileWithHandle(ev1, Buffer.from('v2', 'utf8'), {
            expectedBeforeHash: readRes.sha256,
          }),
        (err) => isCoreError(err) && err.code === 'APPROVAL_MISMATCH',
      );
      assert.equal(fs.readFileSync(filePath, 'utf8'), v1);
    } finally {
      fs.closeSync(extFd);
    }

    // 4. 写入窗口内持锁期间（holdLockMs），外部并发尝试重命名祖先目录为 Junction 必须被 Win32 拒绝
    let renameErrorDuringLock: unknown = null;
    const writePromise = safeWriteFileWithHandle(ev1, Buffer.from('v2_locked', 'utf8'), {
      expectedBeforeHash: readRes.sha256,
      holdLockMs: 250,
    });
    await new Promise((r) => setTimeout(r, 80));
    try {
      fs.renameSync(sub, `${sub}_moved`);
    } catch (err) {
      renameErrorDuringLock = err;
    }
    const writeRes = await writePromise;
    assert.equal(writeRes.operation, 'modify');
    assert.equal(fs.readFileSync(filePath, 'utf8'), 'v2_locked');
    if (process.platform === 'win32') {
      assert.ok(renameErrorDuringLock, 'Win32 持锁期间并发重命名祖先目录必须被系统拒绝');
      assert.equal(WINDOWS_FS_SECURITY_LIMITATIONS.supportsWin32AncestorLockAndFinalPath, true);
    }

    // 5. 新建文件（包括逐级安全建目录）
    const newRel = 'nested/dir/created.txt';
    const evNew = evaluatePath(newRel, ws);
    assert.equal(evNew.ok, true);
    assert.equal(evNew.exists, false);
    const createRes = await safeWriteFileWithHandle(evNew, Buffer.from('created-ok', 'utf8'), {
      expectedBeforeHash: null,
      allowCreateDirsInsideWorkspace: true,
    });
    assert.equal(createRes.operation, 'create');
    assert.equal(fs.readFileSync(path.join(ws, 'nested', 'dir', 'created.txt'), 'utf8'), 'created-ok');
  } finally {
    cleanupRoot(ctx.rootDir);
  }
});

test('D5 POSIX 风格盘符路径归一化：/f/... 等价 F:\\...，不误改其它', () => {
  const ctx = createIsolatedTestContext('jsll-pg-posix-');
  try {
    const ws = ctx.workspaceDir;
    if (process.platform === 'win32') {
      // 纯函数规则：只认单字母盘符段
      assert.equal(normalizeWindowsPosixDrivePath('/f/x'), 'F:\\x');
      assert.equal(normalizeWindowsPosixDrivePath('/f'), 'F:\\');
      assert.equal(normalizeWindowsPosixDrivePath('/f/'), 'F:\\');
      assert.equal(normalizeWindowsPosixDrivePath('/f/a/b'), 'F:\\a\\b');
      // 首段非单字母（POSIX 常规路径）不动
      assert.equal(normalizeWindowsPosixDrivePath('/usr/bin'), '/usr/bin');
      // UNC 保持原样，仍由语法闸拒绝
      assert.equal(normalizeWindowsPosixDrivePath('//server/share'), '//server/share');
      // 已经是 Windows 绝对路径的不动
      assert.equal(normalizeWindowsPosixDrivePath('F:\\x'), 'F:\\x');

      // 整链：把工作区真实路径写成 POSIX 形态（/c/Users/...），必须解析回同一目录，
      // 且不能误判为跨工作区（D5 的另一半：目录漂移 + 跨工作区误判）。
      const wsRoot = path.parse(ws).root;
      const driveLetter = wsRoot.slice(0, 1).toLowerCase();
      const relFromRoot = ws.slice(wsRoot.length - 1).split(path.sep).join('/');
      const posixWs = `/${driveLetter}${relFromRoot}`;
      const ev = evaluatePath(posixWs, ws);
      assert.equal(ev.ok, true, `POSIX 形态工作区路径应解析成功：${posixWs} → ${ev.reason}`);
      assert.equal(ev.isCrossWorkspace, false);
      assert.equal(ev.canonicalRealPath, fs.realpathSync.native(ws));
    } else {
      // 非 win32：归一化必须是恒等，POSIX 语义不被改变
      assert.equal(normalizeWindowsPosixDrivePath('/f/x'), '/f/x');
      assert.equal(normalizeWindowsPosixDrivePath('/usr/bin'), '/usr/bin');
    }
  } finally {
    cleanupRoot(ctx.rootDir);
  }
});
