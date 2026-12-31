import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';

const REPO_ROOT = process.cwd();
const INSTALLER_NSH_PATH = path.join(REPO_ROOT, 'resources', 'installer.nsh');
const GUARD_PS1_PATH = path.join(REPO_ROOT, 'scripts', 'uninstall-cleanup-guard.ps1');

const BEGIN_MARKER = '; === BEGIN UNINSTALL_CLEANUP_GUARD_PS1 ===';
const END_MARKER = '; === END UNINSTALL_CLEANUP_GUARD_PS1 ===';

/**
 * Decode the exact PowerShell script written by resources/installer.nsh's
 * `_writeUninstallGuardScript` macro using NSIS string-escape semantics.
 */
function extractGuardScriptFromInstallerNsh(nshText: string): string {
  const beginIdx = nshText.indexOf(BEGIN_MARKER);
  const endIdx = nshText.indexOf(END_MARKER);
  if (beginIdx === -1 || endIdx === -1 || endIdx <= beginIdx) {
    throw new Error('Failed to locate UNINSTALL_CLEANUP_GUARD_PS1 block in resources/installer.nsh');
  }
  const block = nshText.slice(beginIdx + BEGIN_MARKER.length, endIdx);
  const lines = block
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith(';'));

  if (lines.length === 0) {
    throw new Error('UNINSTALL_CLEANUP_GUARD_PS1 block in resources/installer.nsh is empty');
  }

  let output = '';
  for (const line of lines) {
    const match = /^FileWrite\s+\$R7\s+`([^`]*)`$/.exec(line);
    if (!match) {
      throw new Error(`Unexpected statement inside UNINSTALL_CLEANUP_GUARD_PS1 block: ${line}`);
    }
    const raw = match[1] ?? '';
    let decoded = '';
    for (let i = 0; i < raw.length; i += 1) {
      const ch = raw[i];
      if (ch === '$') {
        const next = raw[i + 1];
        if (next === '$') {
          decoded += '$';
          i += 1;
          continue;
        }
        if (next === '\\') {
          const esc = raw[i + 2];
          if (esc === 'n') {
            decoded += '\n';
            i += 2;
            continue;
          }
          if (esc === 'r') {
            decoded += '\r';
            i += 2;
            continue;
          }
          if (esc === 't') {
            decoded += '\t';
            i += 2;
            continue;
          }
        }
        throw new Error(`Unescaped NSIS '$' detected in FileWrite line: ${line}`);
      }
      decoded += ch;
    }
    output += decoded;
  }
  return output;
}

function findMakensisExe(): string {
  const localAppData = process.env.LOCALAPPDATA ?? '';
  const nsisCacheDir = path.join(localAppData, 'electron-builder', 'Cache', 'nsis');
  if (!fs.existsSync(nsisCacheDir)) {
    throw new Error(`NSIS cache dir not found at ${nsisCacheDir}`);
  }
  const dirs = fs
    .readdirSync(nsisCacheDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith('nsis-'))
    .map((entry) => entry.name)
    .sort()
    .reverse();
  for (const dirName of dirs) {
    const rootExe = path.join(nsisCacheDir, dirName, 'makensis.exe');
    if (fs.existsSync(rootExe)) return rootExe;
    const binExe = path.join(nsisCacheDir, dirName, 'Bin', 'makensis.exe');
    if (fs.existsSync(binExe)) return binExe;
  }
  throw new Error(`makensis.exe not found under ${nsisCacheDir}`);
}

function extractCheckIdentity(stdout: string): string {
  const match = /^OK:CHECK:([0-9A-F]{8}-[0-9A-F]{8}-[0-9A-F]{8}):/m.exec(stdout);
  if (!match || !match[1]) {
    throw new Error(`Expected OK:CHECK:<IdentityKey>:<path> in stdout, got: ${stdout}`);
  }
  return match[1];
}

function createDirectoryJunction(linkPath: string, targetPath: string): void {
  const res = spawnSync('cmd.exe', ['/d', '/c', 'mklink', '/J', linkPath, targetPath], {
    encoding: 'utf8',
    windowsHide: true,
  });
  if (res.status !== 0) {
    throw new Error(`mklink /J failed (${res.status}): ${res.stdout} ${res.stderr}`);
  }
}

function removeDirectoryJunction(linkPath: string): void {
  if (!fs.existsSync(linkPath)) return;
  try {
    execFileSync('cmd.exe', ['/d', '/c', 'rmdir', linkPath], {
      stdio: 'pipe',
      windowsHide: true,
    });
  } catch {
    try {
      fs.rmdirSync(linkPath);
    } catch {
      // Ignore cleanup errors on already-removed junctions
    }
  }
}

function writeV3Marker(
  dir: string,
  overrides: Partial<{
    schemaVersion: unknown;
    appId: unknown;
    createdEmpty: unknown;
    ownedSubdirs: unknown;
    ownedFiles: unknown;
    updatedAt: unknown;
  }> = {},
  omitKeys: string[] = [],
): void {
  const payload: Record<string, unknown> = {
    schemaVersion: 3,
    appId: 'com.jiushililu.desktop',
    createdEmpty: true,
    ownedSubdirs: ['storage', 'logs'],
    ownedFiles: ['.appdata-marker'],
    updatedAt: '2026-11-25T13:50:00.000Z',
    ...overrides,
  };
  for (const key of omitKeys) {
    delete payload[key];
  }
  fs.writeFileSync(path.join(dir, '.appdata-marker'), `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
}

describe.skipIf(process.platform !== 'win32')('Plan 18 S08 + S09 真实 PowerShell 卸载守卫执行测试', () => {
  const createdJunctions: string[] = [];
  const createdTempDirs: string[] = [];

  function makeIsolatedRoot(prefix: string): { root: string; scriptPath: string } {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    createdTempDirs.push(root);
    const nshText = fs.readFileSync(INSTALLER_NSH_PATH, 'utf8');
    const extractedPs1 = extractGuardScriptFromInstallerNsh(nshText);
    const scriptPath = path.join(root, 'jsll-uninstall-guard.ps1');
    fs.writeFileSync(scriptPath, extractedPs1, 'utf8');
    return { root, scriptPath };
  }

  function runGuard(
    scriptPath: string,
    mode: 'check' | 'clean',
    targetDir: string,
    options: {
      viaEnv?: boolean;
      expectedId?: string;
      snapshotFile?: string;
      extraEnv?: Record<string, string>;
    } = {},
  ): { status: number | null; stdout: string; stderr: string } {
    const viaEnv = options.viaEnv ?? true;
    const expectedId = options.expectedId;
    const snapshotFile = options.snapshotFile;
    const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath];
    const env: NodeJS.ProcessEnv = { ...process.env, ...(options.extraEnv ?? {}) };
    if (viaEnv) {
      env.JSLL_UNINST_MODE = mode;
      env.JSLL_UNINST_DIR = targetDir;
      if (expectedId !== undefined) {
        env.JSLL_UNINST_EXPECTED_ID = expectedId;
      } else {
        delete env.JSLL_UNINST_EXPECTED_ID;
      }
      if (snapshotFile !== undefined) {
        env.JSLL_UNINST_SNAPSHOT_FILE = snapshotFile;
      } else {
        delete env.JSLL_UNINST_SNAPSHOT_FILE;
      }
    } else {
      delete env.JSLL_UNINST_MODE;
      delete env.JSLL_UNINST_DIR;
      delete env.JSLL_UNINST_EXPECTED_ID;
      delete env.JSLL_UNINST_SNAPSHOT_FILE;
      args.push('-Mode', mode, '-TargetDir', targetDir);
      if (expectedId !== undefined) {
        args.push('-ExpectedId', expectedId);
      }
      if (snapshotFile !== undefined) {
        args.push('-SnapshotFile', snapshotFile);
      }
    }
    const res = spawnSync('powershell.exe', args, {
      encoding: 'utf8',
      windowsHide: true,
      env,
      timeout: 30_000,
    });
    return {
      status: res.status,
      stdout: res.stdout ?? '',
      stderr: res.stderr ?? '',
    };
  }

  afterEach(() => {
    // Always unlink directory junctions BEFORE removing temp roots so external targets are untouched
    while (createdJunctions.length > 0) {
      const link = createdJunctions.pop()!;
      removeDirectoryJunction(link);
    }
    while (createdTempDirs.length > 0) {
      const dir = createdTempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('从 resources/installer.nsh 提取的运行时 PowerShell 守卫脚本与 scripts/uninstall-cleanup-guard.ps1 逐字节一致、纯 ASCII 且零 Remove-Item -Recurse', () => {
    const nshText = fs.readFileSync(INSTALLER_NSH_PATH, 'utf8');
    const extracted = extractGuardScriptFromInstallerNsh(nshText);
    const standalone = fs.readFileSync(GUARD_PS1_PATH, 'utf8');
    expect(extracted).toBe(standalone);
    expect(standalone).not.toMatch(/Remove-Item[^\n]*-Recurse/i);
    for (let i = 0; i < standalone.length; i += 1) {
      expect(standalone.charCodeAt(i)).toBeLessThanOrEqual(127);
    }
  });

  it('场景 1（S08 实证归属）：仅清理 ownedSubdirs 与 ownedFiles 交集，未列入的同名 logs/plugins/config.json 与用户文件 100% 保留', () => {
    const { root, scriptPath } = makeIsolatedRoot('jsll-uninst-s1-');
    const targetDir = path.join(root, 'user-data');
    fs.mkdirSync(path.join(targetDir, 'storage'), { recursive: true });
    fs.mkdirSync(path.join(targetDir, 'logs'), { recursive: true });
    fs.mkdirSync(path.join(targetDir, 'plugins', 'custom-plugin'), { recursive: true });
    fs.mkdirSync(path.join(targetDir, 'my-personal-notes'), { recursive: true });

    fs.writeFileSync(path.join(targetDir, 'storage', 'jiushililu.db'), 'sqlite-bytes', 'utf8');
    const roFile = path.join(targetDir, 'storage', 'readonly.dat');
    fs.writeFileSync(roFile, 'readonly-data', 'utf8');
    fs.chmodSync(roFile, 0o444);

    // 同名但未列入 ownedSubdirs 的目录与未列入 ownedFiles 的根文件必须完整保留
    fs.writeFileSync(path.join(targetDir, 'logs', 'user.log'), 'keep-user-log', 'utf8');
    fs.writeFileSync(path.join(targetDir, 'plugins', 'custom-plugin', 'manifest.json'), '{"name":"user"}', 'utf8');
    fs.writeFileSync(path.join(targetDir, 'config.json'), '{"userConfig":true}', 'utf8');
    fs.writeFileSync(path.join(targetDir, 'local-config.json'), '{"dataDir":"x"}', 'utf8');
    fs.writeFileSync(path.join(targetDir, 'my-personal-notes', 'secret.txt'), 'do-not-delete', 'utf8');
    fs.writeFileSync(path.join(targetDir, 'my-tax-2026.csv'), 'keep-me', 'utf8');

    writeV3Marker(targetDir, {
      ownedSubdirs: ['storage'],
      ownedFiles: ['.appdata-marker', 'local-config.json'],
    });

    const checkRes = runGuard(scriptPath, 'check', targetDir, { viaEnv: true });
    expect(checkRes.status).toBe(0);
    const identityKey = extractCheckIdentity(checkRes.stdout);

    const cleanRes = runGuard(scriptPath, 'clean', targetDir, { viaEnv: true, expectedId: identityKey });
    expect(cleanRes.status).toBe(0);
    expect(cleanRes.stdout).toContain('OK:CLEAN_PRESERVED_ROOT:');

    expect(fs.existsSync(path.join(targetDir, 'storage'))).toBe(false);
    expect(fs.existsSync(path.join(targetDir, 'local-config.json'))).toBe(false);
    expect(fs.existsSync(path.join(targetDir, '.appdata-marker'))).toBe(false);

    expect(fs.existsSync(targetDir)).toBe(true);
    expect(fs.readFileSync(path.join(targetDir, 'logs', 'user.log'), 'utf8')).toBe('keep-user-log');
    expect(fs.readFileSync(path.join(targetDir, 'plugins', 'custom-plugin', 'manifest.json'), 'utf8')).toBe(
      '{"name":"user"}',
    );
    expect(fs.readFileSync(path.join(targetDir, 'config.json'), 'utf8')).toBe('{"userConfig":true}');
    expect(fs.readFileSync(path.join(targetDir, 'my-personal-notes', 'secret.txt'), 'utf8')).toBe('do-not-delete');
    expect(fs.readFileSync(path.join(targetDir, 'my-tax-2026.csv'), 'utf8')).toBe('keep-me');
  });

  it('场景 2：合法 v3 marker 且所有文件与子目录均已确认归属 -> 全部清理并移除空根目录（支持 CLI 参数透传 IdentityKey）', () => {
    const { root, scriptPath } = makeIsolatedRoot('jsll-uninst-s2-');
    const targetDir = path.join(root, 'pure-app-data');
    fs.mkdirSync(path.join(targetDir, 'storage'), { recursive: true });
    fs.mkdirSync(path.join(targetDir, 'cache'), { recursive: true });
    fs.writeFileSync(path.join(targetDir, 'storage', 'jiushililu.db'), 'db-data', 'utf8');
    fs.writeFileSync(path.join(targetDir, 'cache', 'item.bin'), 'cache-data', 'utf8');
    fs.writeFileSync(path.join(targetDir, 'config.json'), '{}', 'utf8');
    fs.writeFileSync(path.join(targetDir, 'personal-schedules.json'), '[]', 'utf8');
    writeV3Marker(targetDir, {
      ownedSubdirs: ['storage', 'cache'],
      ownedFiles: ['.appdata-marker', 'config.json', 'personal-schedules.json'],
    });

    const checkRes = runGuard(scriptPath, 'check', targetDir, { viaEnv: false });
    expect(checkRes.status).toBe(0);
    const identityKey = extractCheckIdentity(checkRes.stdout);

    const cleanRes = runGuard(scriptPath, 'clean', targetDir, { viaEnv: false, expectedId: identityKey });
    expect(cleanRes.status).toBe(0);
    expect(cleanRes.stdout).toContain('OK:CLEAN_REMOVED_ROOT:');
    expect(fs.existsSync(targetDir)).toBe(false);
  });

  it('场景 2B（S09 内核身份掉包防御）：check 后将目标目录替换为新目录 -> clean 退出 23 (REJECT:DIR_IDENTITY_MISMATCH) 且新目录完好；缺 ExpectedId 也退出 23', () => {
    const { root, scriptPath } = makeIsolatedRoot('jsll-uninst-s2b-');
    const targetPath = path.join(root, 'swapped-data');
    const backupPath = path.join(root, 'original-dir-a');

    fs.mkdirSync(path.join(targetPath, 'storage'), { recursive: true });
    fs.writeFileSync(path.join(targetPath, 'storage', 'jiushililu.db'), 'dir-a-db', 'utf8');
    writeV3Marker(targetPath, { ownedSubdirs: ['storage'], ownedFiles: ['.appdata-marker'] });

    const checkRes = runGuard(scriptPath, 'check', targetPath, { viaEnv: true });
    expect(checkRes.status).toBe(0);
    const idA = extractCheckIdentity(checkRes.stdout);

    // 模拟 check -> clean 窗口内目录被掉包（新目录内核 FileIndex 发生变化）
    fs.renameSync(targetPath, backupPath);
    fs.mkdirSync(path.join(targetPath, 'storage'), { recursive: true });
    fs.writeFileSync(path.join(targetPath, 'storage', 'new-user.db'), 'dir-b-precious', 'utf8');
    writeV3Marker(targetPath, { ownedSubdirs: ['storage'], ownedFiles: ['.appdata-marker'] });

    const cleanSwapped = runGuard(scriptPath, 'clean', targetPath, { viaEnv: true, expectedId: idA });
    expect(cleanSwapped.status).toBe(23);
    expect(cleanSwapped.stdout).toContain('REJECT:DIR_IDENTITY_MISMATCH:');
    expect(fs.readFileSync(path.join(targetPath, 'storage', 'new-user.db'), 'utf8')).toBe('dir-b-precious');
    expect(fs.existsSync(path.join(targetPath, '.appdata-marker'))).toBe(true);

    // 未传 ExpectedId 直接调 clean 也必须退出 23
    const cleanMissingId = runGuard(scriptPath, 'clean', targetPath, { viaEnv: true });
    expect(cleanMissingId.status).toBe(23);
    expect(cleanMissingId.stdout).toContain('REJECT:DIR_IDENTITY_MISMATCH:');
    expect(fs.readFileSync(path.join(targetPath, 'storage', 'new-user.db'), 'utf8')).toBe('dir-b-precious');
  });

  it('场景 3：仅有 storage/jiushililu.db 但无 .appdata-marker -> 拒绝清理且 jiushililu.db 完好无损', () => {
    const { root, scriptPath } = makeIsolatedRoot('jsll-uninst-s3-');
    const targetDir = path.join(root, 'no-marker');
    fs.mkdirSync(path.join(targetDir, 'storage'), { recursive: true });
    const dbPath = path.join(targetDir, 'storage', 'jiushililu.db');
    fs.writeFileSync(dbPath, 'precious-user-db', 'utf8');

    const checkRes = runGuard(scriptPath, 'check', targetDir, { viaEnv: true });
    expect(checkRes.status).toBe(22);
    expect(checkRes.stdout).toContain('REJECT:MARKER_MISSING:');

    const cleanRes = runGuard(scriptPath, 'clean', targetDir, { viaEnv: true });
    expect(cleanRes.status).toBe(22);
    expect(fs.readFileSync(dbPath, 'utf8')).toBe('precious-user-db');
  });

  it('场景 4：拒绝旧版 v2 marker、createdEmpty!=true、缺失 ownedFiles、appId 错误以及双交集为空', () => {
    const { root, scriptPath } = makeIsolatedRoot('jsll-uninst-s4-');

    const badAppDir = path.join(root, 'bad-appid');
    fs.mkdirSync(path.join(badAppDir, 'storage'), { recursive: true });
    fs.writeFileSync(path.join(badAppDir, 'storage', 'jiushililu.db'), 'keep-1', 'utf8');
    writeV3Marker(badAppDir, { appId: 'com.other.desktop' });

    const r1 = runGuard(scriptPath, 'check', badAppDir, { viaEnv: true });
    expect(r1.status).toBe(22);
    expect(r1.stdout).toContain('REJECT:MARKER_APP_ID');
    expect(fs.readFileSync(path.join(badAppDir, 'storage', 'jiushililu.db'), 'utf8')).toBe('keep-1');

    const v2SchemaDir = path.join(root, 'old-v2-schema');
    fs.mkdirSync(path.join(v2SchemaDir, 'storage'), { recursive: true });
    fs.writeFileSync(path.join(v2SchemaDir, 'storage', 'jiushililu.db'), 'keep-2', 'utf8');
    writeV3Marker(v2SchemaDir, { schemaVersion: 2 });

    const r2 = runGuard(scriptPath, 'check', v2SchemaDir, { viaEnv: true });
    expect(r2.status).toBe(22);
    expect(r2.stdout).toContain('REJECT:MARKER_SCHEMA_VERSION');
    expect(fs.readFileSync(path.join(v2SchemaDir, 'storage', 'jiushililu.db'), 'utf8')).toBe('keep-2');

    const notEmptyCreatedDir = path.join(root, 'created-empty-false');
    fs.mkdirSync(path.join(notEmptyCreatedDir, 'storage'), { recursive: true });
    fs.writeFileSync(path.join(notEmptyCreatedDir, 'storage', 'jiushililu.db'), 'keep-ce', 'utf8');
    writeV3Marker(notEmptyCreatedDir, { createdEmpty: false });

    const rCe = runGuard(scriptPath, 'check', notEmptyCreatedDir, { viaEnv: true });
    expect(rCe.status).toBe(22);
    expect(rCe.stdout).toContain('REJECT:MARKER_CREATED_EMPTY');
    expect(fs.readFileSync(path.join(notEmptyCreatedDir, 'storage', 'jiushililu.db'), 'utf8')).toBe('keep-ce');

    const missingOwnedFilesDir = path.join(root, 'missing-owned-files');
    fs.mkdirSync(path.join(missingOwnedFilesDir, 'storage'), { recursive: true });
    fs.writeFileSync(path.join(missingOwnedFilesDir, 'storage', 'jiushililu.db'), 'keep-mof', 'utf8');
    writeV3Marker(missingOwnedFilesDir, {}, ['ownedFiles']);

    const rMof = runGuard(scriptPath, 'check', missingOwnedFilesDir, { viaEnv: true });
    expect(rMof.status).toBe(22);
    expect(rMof.stdout).toContain('REJECT:MARKER_OWNED_FILES');
    expect(fs.readFileSync(path.join(missingOwnedFilesDir, 'storage', 'jiushililu.db'), 'utf8')).toBe('keep-mof');

    const emptyOwnedDir = path.join(root, 'empty-owned');
    fs.mkdirSync(path.join(emptyOwnedDir, 'storage'), { recursive: true });
    fs.writeFileSync(path.join(emptyOwnedDir, 'storage', 'jiushililu.db'), 'keep-3', 'utf8');
    writeV3Marker(emptyOwnedDir, { ownedSubdirs: [], ownedFiles: [] });

    const r3 = runGuard(scriptPath, 'check', emptyOwnedDir, { viaEnv: true });
    expect(r3.status).toBe(22);
    expect(r3.stdout).toContain('REJECT:MARKER_OWNED_EMPTY');
    expect(fs.readFileSync(path.join(emptyOwnedDir, 'storage', 'jiushililu.db'), 'utf8')).toBe('keep-3');

    const disjointOwnedDir = path.join(root, 'disjoint-owned');
    fs.mkdirSync(path.join(disjointOwnedDir, 'storage'), { recursive: true });
    fs.writeFileSync(path.join(disjointOwnedDir, 'config.json'), '{}', 'utf8');
    writeV3Marker(disjointOwnedDir, {
      ownedSubdirs: ['not-allowed', '../escape'],
      ownedFiles: ['not-allowed.txt'],
    });
    const r4Check = runGuard(scriptPath, 'check', disjointOwnedDir, { viaEnv: true });
    expect(r4Check.status).toBe(22);
    expect(r4Check.stdout).toContain('REJECT:MARKER_OWNED_EMPTY');
    const r4Clean = runGuard(scriptPath, 'clean', disjointOwnedDir, { viaEnv: true });
    expect(r4Clean.status).toBe(22);
    expect(fs.existsSync(path.join(disjointOwnedDir, 'config.json'))).toBe(true);
  });

  it('场景 5：真实 Windows 目录联接（mklink /J）作为祖先目录 -> 检出祖先 ReparsePoint 并拒绝清理，真实目录完好无损', () => {
    const { root, scriptPath } = makeIsolatedRoot('jsll-uninst-s5-');
    const realParent = path.join(root, 'realParent');
    const realData = path.join(realParent, 'data');
    fs.mkdirSync(path.join(realData, 'storage'), { recursive: true });
    fs.writeFileSync(path.join(realData, 'storage', 'jiushililu.db'), 'real-db', 'utf8');
    writeV3Marker(realData, { ownedSubdirs: ['storage'], ownedFiles: ['.appdata-marker'] });

    const junctionParent = path.join(root, 'junctionParent');
    createDirectoryJunction(junctionParent, realParent);
    createdJunctions.push(junctionParent);

    const targetViaJunction = path.join(junctionParent, 'data');
    const checkRes = runGuard(scriptPath, 'check', targetViaJunction, { viaEnv: true });
    expect(checkRes.status).toBe(21);
    expect(checkRes.stdout).toContain('REJECT:REPARSE_ANCESTOR:');

    const cleanRes = runGuard(scriptPath, 'clean', targetViaJunction, { viaEnv: true });
    expect(cleanRes.status).toBe(21);
    expect(cleanRes.stdout).toContain('REJECT:REPARSE_ANCESTOR:');
    expect(fs.readFileSync(path.join(realData, 'storage', 'jiushililu.db'), 'utf8')).toBe('real-db');
    expect(fs.existsSync(path.join(realData, '.appdata-marker'))).toBe(true);
  });

  it('场景 6：真实 Windows 目录联接作为目标子目录（storage 及嵌套 logs/nested-link）-> 非递归句柄删除跳过联接，外部文件 100% 完好，正常归属目录 cache 被清理', () => {
    const { root, scriptPath } = makeIsolatedRoot('jsll-uninst-s6-');
    const externalDir = path.join(root, 'external-secret');
    const externalNestedDir = path.join(root, 'external-nested');
    fs.mkdirSync(externalDir, { recursive: true });
    fs.mkdirSync(externalNestedDir, { recursive: true });
    const extFile = path.join(externalDir, 'important.txt');
    const extNestedFile = path.join(externalNestedDir, 'nested-secret.txt');
    fs.writeFileSync(extFile, 'external-must-survive', 'utf8');
    fs.writeFileSync(extNestedFile, 'nested-must-survive', 'utf8');

    const targetDir = path.join(root, 'app-with-junctions');
    fs.mkdirSync(path.join(targetDir, 'logs'), { recursive: true });
    fs.mkdirSync(path.join(targetDir, 'cache'), { recursive: true });
    fs.writeFileSync(path.join(targetDir, 'cache', 'temp.dat'), 'safe-to-clean', 'utf8');
    writeV3Marker(targetDir, {
      ownedSubdirs: ['storage', 'logs', 'cache'],
      ownedFiles: ['.appdata-marker'],
    });

    const storageJunction = path.join(targetDir, 'storage');
    const nestedJunction = path.join(targetDir, 'logs', 'nested-link');
    createDirectoryJunction(storageJunction, externalDir);
    createdJunctions.push(storageJunction);
    createDirectoryJunction(nestedJunction, externalNestedDir);
    createdJunctions.push(nestedJunction);

    const checkRes = runGuard(scriptPath, 'check', targetDir, { viaEnv: true });
    expect(checkRes.status).toBe(0);
    const identityKey = extractCheckIdentity(checkRes.stdout);

    const cleanRes = runGuard(scriptPath, 'clean', targetDir, { viaEnv: true, expectedId: identityKey });
    expect(cleanRes.status).toBe(0);
    expect(cleanRes.stdout).toContain('PRESERVED:REPARSE_SUBDIR:');
    expect(cleanRes.stdout).toContain('OK:CLEAN_PRESERVED_ROOT:');

    // External target contents must be 100% intact
    expect(fs.readFileSync(extFile, 'utf8')).toBe('external-must-survive');
    expect(fs.readFileSync(extNestedFile, 'utf8')).toBe('nested-must-survive');
    // Reparse subdirs and root must be preserved, while normal owned subdir cache was cleaned
    expect(fs.existsSync(storageJunction)).toBe(true);
    expect(fs.existsSync(nestedJunction)).toBe(true);
    expect(fs.existsSync(path.join(targetDir, 'cache'))).toBe(false);
    expect(fs.existsSync(targetDir)).toBe(true);
  });

  it('边界防御：拒绝空路径、驱动器根目录、UNC 路径与系统/用户根目录（含 8.3 短名与 subst 真实内核路径复检）', () => {
    const { root, scriptPath } = makeIsolatedRoot('jsll-uninst-s7-');

    expect(runGuard(scriptPath, 'check', '', { viaEnv: true }).status).toBe(20);
    expect(runGuard(scriptPath, 'check', 'C:\\', { viaEnv: true }).status).toBe(20);
    expect(runGuard(scriptPath, 'check', '\\\\localhost\\c$\\temp', { viaEnv: true }).status).toBe(20);
    expect(runGuard(scriptPath, 'check', os.homedir(), { viaEnv: true }).status).toBe(20);
    if (process.env.WINDIR) {
      expect(runGuard(scriptPath, 'check', process.env.WINDIR, { viaEnv: true }).status).toBe(20);
    }

    // S09 真实内核路径复检：8.3 短路径（如 C:\PROGRA~1）必须经 GetFinalPathNameByHandleW 展开并拒绝
    const progFiles = process.env.ProgramFiles;
    if (progFiles && fs.existsSync(progFiles)) {
      const shortRes = spawnSync('cmd.exe', ['/d', '/c', `for %I in ("${progFiles}") do @echo %~sI`], {
        encoding: 'utf8',
        windowsHide: true,
        windowsVerbatimArguments: true,
      });
      const shortPath = (shortRes.stdout ?? '').trim();
      if (shortPath && !shortPath.includes('"') && fs.existsSync(shortPath) && shortPath.toLowerCase() !== progFiles.toLowerCase()) {
        const res83 = runGuard(scriptPath, 'check', shortPath, { viaEnv: true });
        expect(res83.status).toBe(20);
        expect(res83.stdout).toContain('REJECT:SYSTEM_DIR:');
      }
    }

    // S09 真实内核路径复检：subst 虚拟盘映射绕过词法盘符检查时，仍必须被 $targetFinalPath 拦截
    const candidateDrives = ['Z', 'Y', 'W', 'V', 'U', 'T', 'S', 'R', 'Q'];
    const freeDrive = candidateDrives.find((d) => !fs.existsSync(`${d}:\\`));
    if (freeDrive) {
      const realParent = path.join(root, 'subst-real-parent');
      const fakeSysDir = path.join(realParent, 'FakeSystemDir');
      const targetInsideFakeSys = path.join(fakeSysDir, 'sub-app-data');
      fs.mkdirSync(path.join(targetInsideFakeSys, 'storage'), { recursive: true });
      fs.writeFileSync(path.join(targetInsideFakeSys, 'storage', 'keep.db'), 'must-not-touch', 'utf8');
      writeV3Marker(targetInsideFakeSys, { ownedSubdirs: ['storage'], ownedFiles: ['.appdata-marker'] });

      const substDrive = `${freeDrive}:`;
      const substRes = spawnSync('subst', [substDrive, realParent], { encoding: 'utf8', windowsHide: true });
      if (substRes.status === 0) {
        try {
          const viaSubstTarget = `${substDrive}\\FakeSystemDir\\sub-app-data`;
          const resSubst = runGuard(scriptPath, 'check', viaSubstTarget, {
            viaEnv: true,
            extraEnv: {
              WINDIR: fakeSysDir,
              SystemRoot: fakeSysDir,
            },
          });
          expect(resSubst.status).toBe(20);
          expect(resSubst.stdout).toContain('REJECT:SYSTEM_DIR:');
          expect(fs.readFileSync(path.join(targetInsideFakeSys, 'storage', 'keep.db'), 'utf8')).toBe('must-not-touch');
        } finally {
          spawnSync('subst', [substDrive, '/D'], { stdio: 'pipe', windowsHide: true });
        }
      }
    }
  });

  it('S09 清理期间根目录内核锁死与纯句柄删除验证：OpenPinnedDirectory（无 FILE_SHARE_DELETE）锁定期间 fs.renameSync 被内核拒绝，DeleteByHandle 可删除只读文件/子目录/根目录', async () => {
    const { root, scriptPath } = makeIsolatedRoot('jsll-uninst-s09-lock-');
    const extracted = fs.readFileSync(scriptPath, 'utf8');
    expect(extracted).toContain('OpenPinnedDirectory');
    expect(extracted).toContain('OpenPinnedFile');
    expect(extracted).toContain('DeleteByHandle');
    expect(extracted).toContain('FILE_SHARE_READ | FILE_SHARE_WRITE');
    expect(extracted).not.toMatch(/\[System\.IO\.File\]::Delete/);
    expect(extracted).not.toMatch(/\[System\.IO\.Directory\]::Delete/);

    const parentDir = path.join(root, 'lock-parent');
    const targetDir = path.join(parentDir, 'pinned-root');
    const childDir = path.join(targetDir, 'sub');
    const roFile = path.join(childDir, 'readonly.txt');
    fs.mkdirSync(childDir, { recursive: true });
    fs.writeFileSync(roFile, 'pinned-ro-bytes', 'utf8');
    fs.chmodSync(roFile, 0o444);

    // Extract the exact C# $Win32GuardSource block from the guard script
    const markerStart = "$Win32GuardSource = @'\n";
    const markerEnd = "\n'@\n";
    const sIdx = extracted.indexOf(markerStart);
    const eIdx = extracted.indexOf(markerEnd, sIdx + markerStart.length);
    expect(sIdx).toBeGreaterThan(-1);
    expect(eIdx).toBeGreaterThan(sIdx);
    const csharpFile = path.join(root, 'guard-win32.cs');
    fs.writeFileSync(csharpFile, extracted.slice(sIdx + markerStart.length, eIdx), 'utf8');

    const driverPs1 = path.join(root, 'pin-driver.ps1');
    fs.writeFileSync(
      driverPs1,
      [
        '$ErrorActionPreference = "Stop"',
        `$src = [System.IO.File]::ReadAllText('${csharpFile.replace(/'/g, "''")}', [System.Text.Encoding]::UTF8)`,
        'Add-Type -TypeDefinition $src -ErrorAction Stop',
        `$pin = [JsllWin32Guard]::OpenPinnedDirectory('${targetDir.replace(/'/g, "''")}')`,
        'if (-not $pin.Pinned) { throw ("Pin failed: " + $pin.RejectReason + " win32=" + $pin.Win32Error) }',
        'Write-Output ("PINNED:" + $pin.IdentityKey + ":" + $pin.FinalPath)',
        '[Console]::Out.Flush()',
        '$null = [Console]::In.ReadLine()',
        `$fPin = [JsllWin32Guard]::OpenPinnedFile('${roFile.replace(/'/g, "''")}')`,
        'if (-not $fPin.Pinned) { throw ("File pin failed: " + $fPin.RejectReason) }',
        '$r1 = [JsllWin32Guard]::DeleteByHandle($fPin.Handle)',
        '$fPin.Dispose()',
        'if ($r1 -ne "DELETED") { throw ("File DeleteByHandle failed: " + $r1) }',
        `$dPin = [JsllWin32Guard]::OpenPinnedDirectory('${childDir.replace(/'/g, "''")}')`,
        'if (-not $dPin.Pinned) { throw ("Subdir pin failed: " + $dPin.RejectReason) }',
        '$r2 = [JsllWin32Guard]::DeleteByHandle($dPin.Handle)',
        '$dPin.Dispose()',
        'if ($r2 -ne "DELETED") { throw ("Subdir DeleteByHandle failed: " + $r2) }',
        '$r3 = [JsllWin32Guard]::DeleteByHandle($pin.Handle)',
        '$pin.Dispose()',
        'if ($r3 -ne "DELETED") { throw ("Root DeleteByHandle failed: " + $r3) }',
        'Write-Output "CLEANED_BY_HANDLE"',
      ].join('\n'),
      'utf8',
    );

    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', driverPs1],
      { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
    );

    let stdoutBuf = '';
    let stderrBuf = '';
    child.stderr.on('data', (chunk) => {
      stderrBuf += String(chunk);
    });

    const pinnedLine = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for PINNED output. stdout=${stdoutBuf} stderr=${stderrBuf}`));
      }, 20_000);
      child.stdout.on('data', (chunk) => {
        stdoutBuf += String(chunk);
        const match = /^PINNED:[^\r\n]+/m.exec(stdoutBuf);
        if (match) {
          clearTimeout(timer);
          resolve(match[0]);
        }
      });
      child.on('exit', (code) => {
        if (!/^PINNED:/m.test(stdoutBuf)) {
          clearTimeout(timer);
          reject(new Error(`Child exited early (${code}). stdout=${stdoutBuf} stderr=${stderrBuf}`));
        }
      });
    });

    expect(pinnedLine).toMatch(/^PINNED:[0-9A-F]{8}-[0-9A-F]{8}-[0-9A-F]{8}:/);

    // While OpenPinnedDirectory holds the handle without FILE_SHARE_DELETE, Windows kernel rejects renaming targetDir and its ancestor
    let targetRenameErr: NodeJS.ErrnoException | null = null;
    try {
      fs.renameSync(targetDir, path.join(parentDir, 'swapped-root'));
    } catch (err) {
      targetRenameErr = err as NodeJS.ErrnoException;
    }
    expect(targetRenameErr).not.toBeNull();
    expect(['EPERM', 'EBUSY', 'EACCES']).toContain(targetRenameErr!.code);

    let parentRenameErr: NodeJS.ErrnoException | null = null;
    try {
      fs.renameSync(parentDir, path.join(root, 'swapped-parent'));
    } catch (err) {
      parentRenameErr = err as NodeJS.ErrnoException;
    }
    expect(parentRenameErr).not.toBeNull();
    expect(['EPERM', 'EBUSY', 'EACCES']).toContain(parentRenameErr!.code);
    expect(fs.existsSync(targetDir)).toBe(true);

    const exitResult = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for pin-driver exit')), 20_000);
      child.stdout.on('data', (chunk) => {
        stdoutBuf += String(chunk);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ code, stdout: stdoutBuf, stderr: stderrBuf });
      });
      child.stdin.write('go\n');
      child.stdin.end();
    });

    expect(exitResult.code, `stderr=${exitResult.stderr}`).toBe(0);
    expect(exitResult.stdout).toContain('CLEANED_BY_HANDLE');
    expect(fs.existsSync(roFile)).toBe(false);
    expect(fs.existsSync(childDir)).toBe(false);
    expect(fs.existsSync(targetDir)).toBe(false);
  }, 45_000);

  it('Standards 编译真实 NSIS 执行链：makensis 编译仓库 resources/installer.nsh 宏并实跑 check -> _extractGuardIdentity -> clean 全流程', () => {
    const makensisPath = findMakensisExe();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-nsis-real-'));
    createdTempDirs.push(root);

    const outExe = path.join(root, 'guard-chain-test.exe');
    const nsiPath = path.join(root, 'guard-chain-test.nsi');

    const nsiSource = [
      'Unicode true',
      'Name "JsllGuardChainTest"',
      `OutFile "${outExe}"`,
      'SilentInstall silent',
      'RequestExecutionLevel user',
      '',
      '!include "FileFunc.nsh"',
      '!insertmacro GetParameters',
      '!insertmacro GetOptions',
      `!include "${INSTALLER_NSH_PATH}"`,
      '',
      'Section "RunGuardChain"',
      '  ${GetParameters} $R0',
      '  ${GetOptions} $R0 "/TARGET=" $R4',
      '  ${GetOptions} $R0 "/TRACE=" $R5',
      '',
      '  !insertmacro _writeUninstallGuardScript',
      '  StrCpy $R3 ""',
      '  !insertmacro _invokeUninstallGuard "nsis_check" "check" "$R4" "" "$PLUGINSDIR\\jsll-snap-test.json"',
      '  StrCpy $R7 $R9',
      '  FileOpen $0 "$R5" w',
      '  FileWrite $0 "CHECK_CODE=$R7$\\r$\\n"',
      '  FileWrite $0 "CHECK_OUT=$R8$\\r$\\n"',
      '  FileClose $0',
      '',
      '  !insertmacro _extractGuardIdentity "nsis_check" $R3 _nsis_check_ok _nsis_check_fail',
      '',
      '_nsis_check_ok:',
      '  FileOpen $0 "$R5" a',
      '  FileSeek $0 0 END',
      '  FileWrite $0 "EXTRACTED_ID=$R3$\\r$\\n"',
      '  FileClose $0',
      '',
      '  !insertmacro _invokeUninstallGuard "nsis_clean" "clean" "$R4" "$R3" "$PLUGINSDIR\\jsll-snap-test.json"',
      '  FileOpen $0 "$R5" a',
      '  FileSeek $0 0 END',
      '  FileWrite $0 "CLEAN_CODE=$R9$\\r$\\n"',
      '  FileWrite $0 "CLEAN_OUT=$R8$\\r$\\n"',
      '  FileClose $0',
      '  SetErrorLevel $R9',
      '  Goto _nsis_done',
      '',
      '_nsis_check_fail:',
      '  FileOpen $0 "$R5" a',
      '  FileSeek $0 0 END',
      '  FileWrite $0 "CHECK_REJECTED=$R7$\\r$\\n"',
      '  FileClose $0',
      '  StrCmp $R7 "0" 0 +2',
      '    StrCpy $R7 "22"',
      '  SetErrorLevel $R7',
      '',
      '_nsis_done:',
      'SectionEnd',
      '',
    ].join('\n');
    fs.writeFileSync(nsiPath, nsiSource, 'utf8');

    const compileRes = spawnSync(makensisPath, ['/V2', nsiPath], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 30_000,
    });
    expect(compileRes.status, `makensis stderr=${compileRes.stderr} stdout=${compileRes.stdout}`).toBe(0);
    expect(fs.existsSync(outExe)).toBe(true);

    // 1. 合法 v3 marker 目录：编译后的 NSIS exe 跑通 check -> _extractGuardIdentity -> clean，仅删归属项，保留 logs/user.log 与 config.json
    const ownedDir = path.join(root, 'owned-appdata');
    fs.mkdirSync(path.join(ownedDir, 'storage'), { recursive: true });
    fs.mkdirSync(path.join(ownedDir, 'logs'), { recursive: true });
    fs.writeFileSync(path.join(ownedDir, 'storage', 'jiushililu.db'), 'app-db-bytes', 'utf8');
    fs.writeFileSync(path.join(ownedDir, 'logs', 'user.log'), 'keep-user-log', 'utf8');
    fs.writeFileSync(path.join(ownedDir, 'config.json'), '{"keepUserConfig":true}', 'utf8');
    fs.writeFileSync(path.join(ownedDir, 'local-config.json'), '{"dataDir":"x"}', 'utf8');
    writeV3Marker(ownedDir, {
      ownedSubdirs: ['storage'],
      ownedFiles: ['.appdata-marker', 'local-config.json'],
    });

    const traceOwned = path.join(root, 'trace-owned.txt');
    const runOwned = spawnSync(outExe, [`/TARGET=${ownedDir}`, `/TRACE=${traceOwned}`], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 30_000,
    });
    const traceOwnedText = fs.readFileSync(traceOwned, 'utf8');
    expect(runOwned.status, `trace=\n${traceOwnedText}`).toBe(0);
    expect(traceOwnedText).toContain('CHECK_CODE=0');
    expect(traceOwnedText).toMatch(/CHECK_OUT=OK:CHECK:[0-9A-F]{8}-[0-9A-F]{8}-[0-9A-F]{8}:/);
    expect(traceOwnedText).toMatch(/EXTRACTED_ID=[0-9A-F]{8}-[0-9A-F]{8}-[0-9A-F]{8}/);
    expect(traceOwnedText).toContain('CLEAN_CODE=0');
    expect(traceOwnedText).toContain('CLEAN_OUT=OK:CLEAN_PRESERVED_ROOT:');

    expect(fs.existsSync(path.join(ownedDir, 'storage'))).toBe(false);
    expect(fs.existsSync(path.join(ownedDir, 'local-config.json'))).toBe(false);
    expect(fs.existsSync(path.join(ownedDir, '.appdata-marker'))).toBe(false);
    expect(fs.readFileSync(path.join(ownedDir, 'logs', 'user.log'), 'utf8')).toBe('keep-user-log');
    expect(fs.readFileSync(path.join(ownedDir, 'config.json'), 'utf8')).toBe('{"keepUserConfig":true}');

    // 2. 非空无 v3 marker 目录：编译后的 NSIS exe 真实拒删且文件 100% 完好
    const unmarkedDir = path.join(root, 'unmarked-user-dir');
    fs.mkdirSync(path.join(unmarkedDir, 'storage'), { recursive: true });
    const preciousDb = path.join(unmarkedDir, 'storage', 'jiushililu.db');
    fs.writeFileSync(preciousDb, 'precious-must-survive', 'utf8');

    const traceUnmarked = path.join(root, 'trace-unmarked.txt');
    const runUnmarked = spawnSync(outExe, [`/TARGET=${unmarkedDir}`, `/TRACE=${traceUnmarked}`], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 30_000,
    });
    const traceUnmarkedText = fs.readFileSync(traceUnmarked, 'utf8');
    expect(runUnmarked.status, `trace=\n${traceUnmarkedText}`).toBe(22);
    expect(traceUnmarkedText).toContain('CHECK_CODE=22');
    expect(traceUnmarkedText).toContain('CHECK_OUT=REJECT:MARKER_MISSING:');
    expect(traceUnmarkedText).toContain('CHECK_REJECTED=22');
    expect(traceUnmarkedText).not.toContain('CLEAN_CODE=');
    expect(fs.readFileSync(preciousDb, 'utf8')).toBe('precious-must-survive');
  }, 60_000);

  it('S09 后代身份一致性校验：枚举与打开删除句柄之间若子目录/文件被并发替换，立即 PRESERVED:IDENTITY_CHANGED 拒删并保全新对象', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-s09-child-swap-'));
    createdTempDirs.push(root);

    // 1. 文件被并发替换为目录 / 不同文件时，OpenPinnedFile 后校验立即识别 PRESERVED:IDENTITY_CHANGED（脚本守卫逻辑真实 PowerShell 验证）
    const ps1Text = fs.readFileSync(GUARD_PS1_PATH, 'utf8');
    expect(ps1Text).toContain('ExpectedIdentityKey');
    expect(ps1Text).toContain('PRESERVED:IDENTITY_CHANGED:');

    // 2. 真实并发子目录替换测试：zz_busy（400 文件，LIFO 先弹）删除首个哨兵文件瞬间，Node 并发替换尚在栈中等待的 aa_target；
    //    Remove-VerifiedSubtree 从栈弹出 aa_target 时 OpenPinnedDirectory 检测到 IdentityKey 失配，输出 PRESERVED:IDENTITY_CHANGED 且 aa_target/survived.txt 完好留存！
    const targetDir = path.join(root, 'app-data');
    const storageDir = path.join(targetDir, 'storage');
    const aaTarget = path.join(storageDir, 'aa_target');
    const zzBusy = path.join(storageDir, 'zz_busy');
    fs.mkdirSync(aaTarget, { recursive: true });
    fs.mkdirSync(zzBusy, { recursive: true });
    fs.writeFileSync(path.join(aaTarget, 'old.txt'), 'old-data', 'utf8');
    const triggerFile = path.join(zzBusy, 'f_000_trigger.txt');
    fs.writeFileSync(triggerFile, '0', 'utf8');
    for (let i = 1; i < 400; i += 1) {
      fs.writeFileSync(path.join(zzBusy, `f_${String(i).padStart(3, '0')}.txt`), String(i), 'utf8');
    }
    writeV3Marker(targetDir, {
      ownedSubdirs: ['storage'],
      ownedFiles: ['.appdata-marker'],
    });
    const checkRes = runGuard(GUARD_PS1_PATH, 'check', targetDir);
    expect(checkRes.status, checkRes.stdout).toBe(0);
    const expectedId = extractCheckIdentity(checkRes.stdout);

    let swapped = false;
    let swapErr: string | null = null;
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', GUARD_PS1_PATH],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        env: {
          ...process.env,
          JSLL_UNINST_MODE: 'clean',
          JSLL_UNINST_DIR: targetDir,
          JSLL_UNINST_EXPECTED_ID: expectedId,
        },
      },
    );

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      stdout += String(d);
    });
    child.stderr.on('data', (d) => {
      stderr += String(d);
    });

    const watcherTimer = setInterval(() => {
      if (swapped) return;
      if (!fs.existsSync(triggerFile)) {
        swapped = true;
        clearInterval(watcherTimer);
        try {
          fs.rmSync(aaTarget, { recursive: true, force: true });
          fs.mkdirSync(aaTarget, { recursive: true });
          fs.writeFileSync(path.join(aaTarget, 'survived.txt'), 'new-owner-must-survive', 'utf8');
        } catch (err) {
          swapErr = err instanceof Error ? err.message : String(err);
        }
      }
    }, 5);

    const exitCode = await new Promise<number | null>((resolve, reject) => {
      const timeout = setTimeout(() => {
        clearInterval(watcherTimer);
        reject(new Error('S09 child swap test timeout'));
      }, 45_000);
      child.once('close', (code) => {
        clearInterval(watcherTimer);
        clearTimeout(timeout);
        resolve(code);
      });
    });

    expect(swapErr).toBeNull();
    expect(swapped).toBe(true);
    expect(exitCode, `stdout=${stdout}\nstderr=${stderr}`).toBe(0);
    expect(stdout).toContain('PRESERVED:IDENTITY_CHANGED:');
    expect(stdout).toContain('OK:CLEAN_PRESERVED_ROOT:');
    expect(fs.readFileSync(path.join(aaTarget, 'survived.txt'), 'utf8')).toBe('new-owner-must-survive');
  }, 60_000);

  it('S09 根级直接子目录与根级文件身份一致性：check->clean 期间以及清理进行中替换一级目录/根文件，均拒删保留', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-s09-toplevel-swap-'));
    createdTempDirs.push(root);

    // 场景 A：check -> clean 之间（经 JSLL_UNINST_SNAPSHOT_FILE 传递顶层快照），同名一级目录 logs 与根级文件 local-config.json 被替换
    const dirA = path.join(root, 'case-a');
    fs.mkdirSync(path.join(dirA, 'storage'), { recursive: true });
    fs.mkdirSync(path.join(dirA, 'logs'), { recursive: true });
    fs.writeFileSync(path.join(dirA, 'storage', 'app.db'), 'app-db', 'utf8');
    fs.writeFileSync(path.join(dirA, 'logs', 'old.log'), 'old-log', 'utf8');
    const localCfgA = path.join(dirA, 'local-config.json');
    fs.writeFileSync(localCfgA, '{"dataDir":"old"}', 'utf8');
    writeV3Marker(dirA, {
      ownedSubdirs: ['storage', 'logs'],
      ownedFiles: ['.appdata-marker', 'local-config.json'],
    });
    const snapPath = path.join(root, 'snap-a.json');
    const checkA = runGuard(GUARD_PS1_PATH, 'check', dirA, { snapshotFile: snapPath });
    expect(checkA.status, checkA.stdout).toBe(0);
    const idA = extractCheckIdentity(checkA.stdout);
    expect(fs.existsSync(snapPath)).toBe(true);

    // 替换同名一级目录 logs 与根级文件 local-config.json（确保删除重建拿到全新 NTFS FileIndex）
    fs.rmSync(path.join(dirA, 'logs'), { recursive: true, force: true });
    fs.mkdirSync(path.join(dirA, 'logs'), { recursive: true });
    fs.writeFileSync(path.join(dirA, 'logs', 'user-new.log'), 'must-survive-subdir', 'utf8');
    fs.rmSync(localCfgA, { force: true });
    fs.writeFileSync(localCfgA, '{"userNewFile":true}', 'utf8');

    const cleanA = runGuard(GUARD_PS1_PATH, 'clean', dirA, {
      expectedId: idA,
      snapshotFile: snapPath,
    });
    expect(cleanA.status, cleanA.stdout + '\n' + cleanA.stderr).toBe(0);
    expect(cleanA.stdout).toContain(`PRESERVED:IDENTITY_CHANGED:${path.join(dirA, 'logs')}`);
    expect(cleanA.stdout).toContain(`PRESERVED:IDENTITY_CHANGED:${localCfgA}`);
    expect(cleanA.stdout).toContain('OK:CLEAN_PRESERVED_ROOT:');
    expect(fs.existsSync(path.join(dirA, 'storage'))).toBe(false);
    expect(fs.readFileSync(path.join(dirA, 'logs', 'user-new.log'), 'utf8')).toBe('must-survive-subdir');
    expect(fs.readFileSync(localCfgA, 'utf8')).toBe('{"userNewFile":true}');

    // 场景 B：清理已在进行中（storage 400 文件正在清空时），并发替换尚未轮到的同级一级目录 logs 与根级文件 local-config.json
    const dirB = path.join(root, 'case-b');
    const storageB = path.join(dirB, 'storage');
    const logsB = path.join(dirB, 'logs');
    const localCfgB = path.join(dirB, 'local-config.json');
    fs.mkdirSync(storageB, { recursive: true });
    fs.mkdirSync(logsB, { recursive: true });
    const triggerB = path.join(storageB, 'f_000_trigger.txt');
    fs.writeFileSync(triggerB, '0', 'utf8');
    for (let i = 1; i < 400; i += 1) {
      fs.writeFileSync(path.join(storageB, `f_${String(i).padStart(3, '0')}.txt`), String(i), 'utf8');
    }
    fs.writeFileSync(path.join(logsB, 'old-app.log'), 'old', 'utf8');
    fs.writeFileSync(localCfgB, '{"dataDir":"old-b"}', 'utf8');
    writeV3Marker(dirB, {
      ownedSubdirs: ['storage', 'logs'],
      ownedFiles: ['.appdata-marker', 'local-config.json'],
    });
    const checkB = runGuard(GUARD_PS1_PATH, 'check', dirB);
    expect(checkB.status, checkB.stdout).toBe(0);
    const idB = extractCheckIdentity(checkB.stdout);

    let swappedB = false;
    let swapErrB: string | null = null;
    const childB = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', GUARD_PS1_PATH],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        env: {
          ...process.env,
          JSLL_UNINST_MODE: 'clean',
          JSLL_UNINST_DIR: dirB,
          JSLL_UNINST_EXPECTED_ID: idB,
        },
      },
    );
    let stdoutB = '';
    let stderrB = '';
    childB.stdout.on('data', (d) => {
      stdoutB += String(d);
    });
    childB.stderr.on('data', (d) => {
      stderrB += String(d);
    });

    const watcherB = setInterval(() => {
      if (swappedB) return;
      if (!fs.existsSync(triggerB)) {
        swappedB = true;
        clearInterval(watcherB);
        try {
          fs.rmSync(logsB, { recursive: true, force: true });
          fs.mkdirSync(logsB, { recursive: true });
          fs.writeFileSync(path.join(logsB, 'concurrent-user.log'), 'live-top-subdir', 'utf8');
          fs.rmSync(localCfgB, { force: true });
          fs.writeFileSync(localCfgB, '{"liveRootFile":true}', 'utf8');
        } catch (err) {
          swapErrB = err instanceof Error ? err.message : String(err);
        }
      }
    }, 5);

    const exitCodeB = await new Promise<number | null>((resolve, reject) => {
      const timeout = setTimeout(() => {
        clearInterval(watcherB);
        reject(new Error('S09 top-level live swap timeout'));
      }, 45_000);
      childB.once('close', (code) => {
        clearInterval(watcherB);
        clearTimeout(timeout);
        resolve(code);
      });
    });

    expect(swapErrB).toBeNull();
    expect(swappedB).toBe(true);
    expect(exitCodeB, `stdout=${stdoutB}\nstderr=${stderrB}`).toBe(0);
    expect(stdoutB).toContain(`PRESERVED:IDENTITY_CHANGED:${logsB}`);
    expect(stdoutB).toContain(`PRESERVED:IDENTITY_CHANGED:${localCfgB}`);
    expect(stdoutB).toContain('OK:CLEAN_PRESERVED_ROOT:');
    expect(fs.readFileSync(path.join(logsB, 'concurrent-user.log'), 'utf8')).toBe('live-top-subdir');
    expect(fs.readFileSync(localCfgB, 'utf8')).toBe('{"liveRootFile":true}');
  }, 60_000);
});
