import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type {
  DesktopAutomationDriverInstallProgress, DesktopAutomationDriverSource, DesktopAutomationDriverStatus,
} from '../shared/desktop.js';

const binaries = ['cua-driver.exe', 'cua-driver-uia.exe', 'cua-cursor-theme.exe'];
const exec = promisify(execFile);
const system = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
const shell = path.join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe');

async function powershell(script: string, vars: Record<string, string>) {
  const { stdout } = await exec(shell, ['-NoProfile', '-NonInteractive', '-Command',
    "$ErrorActionPreference='Stop'; " + script], {
    windowsHide: true, timeout: 60000, env: { ...process.env, ...vars },
  });
  return stdout.trim();
}

async function signed(file: string) {
  return (await powershell(
    "$s=Get-AuthenticodeSignature -LiteralPath $env:CUA_FILE; ($s.Status -eq 'Valid' -and $s.SignerCertificate.Subject.Contains('Cua AI, Inc.'))",
    { CUA_FILE: file },
  )) === 'True';
}

async function extract(archive: string, destination: string) {
  await powershell(String.raw`
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $zip = [IO.Compression.ZipFile]::OpenRead($env:CUA_ARCHIVE)
    try {
      $total = 0L
      foreach ($entry in $zip.Entries) {
        $name = $entry.FullName.Replace('\','/')
        if ($name -match '(^/|:|(^|/)\.\.(/|$)|perception|omniparser|agpl)' -or
            (($entry.ExternalAttributes -band 0x400) -ne 0) -or
            ((($entry.ExternalAttributes -shr 16) -band 0xf000) -eq 0xa000)) { throw 'Unsafe zip entry' }
        $leaf = [IO.Path]::GetFileName($name)
        if ($leaf -in ($env:CUA_FILES -split ',')) {
          $total += $entry.Length
          if ($total -gt 512MB) { throw 'Archive too large' }
          [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, [IO.Path]::Combine($env:CUA_DEST,$leaf))
        }
      }
    } finally { $zip.Dispose() }
`, { CUA_ARCHIVE: archive, CUA_DEST: destination, CUA_FILES: binaries.join(',') });
}

export interface CuaDriverManagerOptions {
  driverRootDir: string;
  platform?: NodeJS.Platform;
  fetchImpl?: typeof fetch;
  extractZip?: (archive: string, destination: string) => Promise<void>;
  verifySignature?: (file: string) => Promise<boolean>;
  runCommand?: (file: string, args: string[]) => Promise<string | { stdout: string }>;
  detectExternalCandidates?: () => string[] | Promise<string[]>;
  releaseVersion?: string;
  maxDownloadBytes?: number;
}

export interface DriverInstallOptions {
  mirrorBaseUrl?: string;
  signal?: AbortSignal;
  onProgress?: (progress: DesktopAutomationDriverInstallProgress) => void;
}

export function driverStatus(state: DesktopAutomationDriverStatus['state'], error: string | null = null): DesktopAutomationDriverStatus {
  return { state, source: null, executablePath: null, version: null, signatureValid: null, telemetryDisabled: null, error };
}

async function stat(file: string) {
  return fs.lstat(file).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== 'ENOENT') throw err;
    return null;
  });
}

async function safeDirectory(dir: string) {
  const info = await stat(dir);
  if (info && (!info.isDirectory() || info.isSymbolicLink())) throw Error('Unsafe driver directory');
  return Boolean(info);
}

async function checkPE(file: string) {
  if (!(await stat(file))?.isFile()) throw Error('Missing driver binary');
  const handle = await fs.open(file, 'r');
  try {
    const buf = Buffer.alloc(64);
    if ((await handle.read(buf, 0, 64, 0)).bytesRead !== 64 || buf.readUInt16LE() !== 0x5a4d ||
        (await handle.read(buf, 0, 6, buf.readUInt32LE(60))).bytesRead !== 6 ||
        buf.readUInt32LE() !== 0x4550 || buf.readUInt16LE(4) !== 0x8664) throw Error('Invalid x64 PE');
  } finally {
    await handle.close();
  }
}

export class CuaDriverManager {
  private busy = false;
  private installing?: DesktopAutomationDriverStatus;
  private readonly root: string;
  private readonly bin: string;
  private readonly windows: boolean;
  private readonly verify: typeof signed;

  constructor(private readonly options: CuaDriverManagerOptions) {
    this.root = path.resolve(options.driverRootDir);
    if (!options.driverRootDir || this.root === path.parse(this.root).root) throw Error('Unsafe driver root');
    this.bin = path.join(this.root, 'bin');
    this.windows = (options.platform ?? process.platform) === 'win32';
    this.verify = options.verifySignature ?? signed;
  }

  private async run(file: string, args: string[]) {
    const result = this.options.runCommand
      ? await this.options.runCommand(file, args)
      : await exec(file, args, { windowsHide: true, timeout: 10000 });
    return typeof result === 'string' ? result : result.stdout;
  }

  private async *external() {
    if (this.options.detectExternalCandidates) {
      yield* await this.options.detectExternalCandidates();
      return;
    }
    if (process.env.CUA_DRIVER_PATH) yield process.env.CUA_DRIVER_PATH;
    if (process.env.LOCALAPPDATA) {
      for (const dir of ['Cua/cua-driver', 'trycua/cua-driver-rs']) {
        yield path.join(process.env.LOCALAPPDATA, 'Programs', dir, 'bin', binaries[0]);
      }
    }
    const found = await this.run(path.join(system, 'where.exe'), [binaries[0]]).catch(() => '');
    yield* found.split(/\r?\n/).filter(Boolean);
  }

  private async probe(file: string, source: DesktopAutomationDriverSource) {
    const result = { ...driverStatus('invalid'), source, executablePath: file };
    const telemetryIsDisabled = (output: string) => {
      const first = output.trim().split(/\r?\n/, 1)[0]?.trim() ?? '';
      return /^(?:disabled|telemetry:\s*disabled(?:\s+via\s+.+|\s+\(source:\s*[^)]+\))?)$/i.test(first);
    };
    try {
      const info = await stat(file);
      if (!info) return null;
      if (!info.isFile()) throw Error('Not a regular driver file');
      result.signatureValid = await this.verify(file);
      if (!result.signatureValid) throw Error('Invalid Cua AI, Inc. signature');
      const match = /(\d+)\.(\d+)\.(\d+)/.exec(await this.run(file, ['--version']));
      result.version = match?.[0] ?? null;
      if (!match || (+match[1] === 0 && +match[2] < 73)) throw Error('Requires cua-driver >= 0.73.0');
      result.telemetryDisabled = telemetryIsDisabled(await this.run(file, ['telemetry', 'status']));
      if (!result.telemetryDisabled) {
        await this.run(file, ['telemetry', 'disable']);
        result.telemetryDisabled = telemetryIsDisabled(await this.run(file, ['telemetry', 'status']));
      }
      if (!result.telemetryDisabled) throw Error('Telemetry still enabled');
      result.state = source === 'managed' ? 'ready_managed' : 'ready_detected';
    } catch (err) {
      result.error = String(err);
    }
    return result;
  }

  async getDriverStatus(): Promise<DesktopAutomationDriverStatus> {
    if (!this.windows) return driverStatus('unsupported', 'Windows only');
    if (this.installing) return this.installing;
    await safeDirectory(this.root);
    await safeDirectory(this.bin);
    let invalid = await this.probe(path.join(this.bin, binaries[0]), 'managed');
    if (invalid?.state === 'ready_managed') return invalid;
    for await (const file of this.external()) {
      const candidate = await this.probe(file, 'external');
      if (candidate?.state === 'ready_detected') return candidate;
      invalid ??= candidate;
    }
    return invalid ?? driverStatus('missing');
  }

  private async download(archive: string, options: DriverInstallOptions) {
    const version = this.options.releaseVersion ?? '0.84.1';
    const name = 'cua-driver-rs-' + version + '-x86_64-pc-windows-msvc.zip';
    const base = options.mirrorBaseUrl ?? 'https://github.com/trycua/cua/releases/download/cua-driver-rs-v' + version;
    const url = new URL(base);
    if (!/^https:\/\/[^/@?#\\]+(?:[/?]|$)/i.test(base) || url.username || url.password || base.includes('#')) throw Error('Invalid HTTPS mirror');
    const get = async (asset: string) => {
      const target = new URL(url);
      target.pathname = url.pathname.replace(/\/$/, '') + '/' + asset;
      const response = await (this.options.fetchImpl ?? fetch)(target.href, { signal: options.signal, redirect: 'follow' });
      if (!response.ok || !response.body || (response.url && new URL(response.url).protocol !== 'https:')) {
        throw Error('Invalid HTTPS response ' + response.status);
      }
      return response;
    };
    const sums = await get('SHA256SUMS');
    const manifest = sums.body!.getReader();
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    try {
      for (;;) {
        options.signal?.throwIfAborted();
        const { done, value } = await manifest.read();
        if (done) break;
        bytes += value.length;
        if (bytes > 1024 * 1024) throw Error('SHA256SUMS too large');
        chunks.push(value);
      }
    } finally {
      await manifest.cancel().catch(() => undefined);
    }
    const lines = Buffer.concat(chunks).toString('utf8').split(/\r?\n/).filter(line => line.trim().split(/\s+\*?/).at(-1) === name);
    const hash = /^([a-f0-9]{64})\s+\*?(\S+)\s*$/.exec(lines[0] ?? '');
    if (lines.length !== 1 || hash?.[2] !== name) throw Error('Invalid SHA256SUMS');
    options.signal?.throwIfAborted();
    const response = await get(name);
    const limit = this.options.maxDownloadBytes ?? 150 * 1024 * 1024;
    const totalBytes = Number(response.headers.get('content-length')) || null;
    const reader = response.body!.getReader();
    const cancel = () => { void reader.cancel().catch(() => undefined); };
    const digest = createHash('sha256');
    let downloadedBytes = 0;
    const handle = await fs.open(archive, 'wx');
    options.signal?.addEventListener('abort', cancel, { once: true });
    try {
      if (totalBytes && totalBytes > limit) throw Error('Download too large');
      for (;;) {
        options.signal?.throwIfAborted();
        const { done, value } = await reader.read();
        if (done) break;
        downloadedBytes += value.byteLength;
        if (downloadedBytes > limit) throw Error('Download too large');
        digest.update(value);
        await handle.writeFile(value);
        const progress = { downloadedBytes, totalBytes, percent: totalBytes ? Math.min(100, Math.floor(downloadedBytes * 100 / totalBytes)) : null };
        this.installing = { ...driverStatus('installing'), progress };
        options.onProgress?.(progress);
      }
      options.signal?.throwIfAborted();
      if (digest.digest('hex') !== hash[1]) throw Error('SHA-256 mismatch');
    } finally {
      options.signal?.removeEventListener('abort', cancel);
      await reader.cancel().catch(() => undefined);
      await handle.close();
    }
  }

  async installDriver(options: DriverInstallOptions = {}): Promise<DesktopAutomationDriverStatus> {
    if (!this.windows) return driverStatus('unsupported', 'Windows only');
    if (this.busy) throw Error('Driver operation in progress');
    this.busy = true;
    this.installing = driverStatus('installing');
    const id = randomUUID();
    const stage = path.join(this.root, '.staging-' + id);
    const next = path.join(stage, 'bin');
    const backup = path.join(this.root, '.backup-' + id);
    const archive = path.join(stage, 'archive.zip.part');
    let created = false;
    try {
      options.signal?.throwIfAborted();
      await safeDirectory(this.root);
      await fs.mkdir(this.root, { recursive: true });
      await fs.mkdir(stage);
      created = true;
      await this.download(archive, options);
      options.signal?.throwIfAborted();
      await fs.mkdir(next);
      await (this.options.extractZip ?? extract)(archive, next);
      await safeDirectory(next);
      const entries = await fs.readdir(next);
      if (entries.length !== binaries.length || entries.some(name => !binaries.includes(name))) throw Error('Unexpected driver files');
      for (const name of binaries) {
        options.signal?.throwIfAborted();
        const file = path.join(next, name);
        await checkPE(file);
        if (!await this.verify(file)) throw Error('Invalid Cua AI, Inc. signature');
      }
      const previous = await safeDirectory(this.bin);
      options.signal?.throwIfAborted();
      if (previous) await fs.rename(this.bin, backup);
      let published = false;
      let status;
      try {
        await fs.rename(next, this.bin);
        published = true;
        const file = path.join(this.bin, binaries[0]);
        await this.run(file, ['telemetry', 'disable']);
        status = await this.probe(file, 'managed');
        options.signal?.throwIfAborted();
        if (!status?.telemetryDisabled) throw Error(status?.error ?? 'Telemetry still enabled');
      } catch (error) {
        if (published) await fs.rename(this.bin, next);
        if (previous) await fs.rename(backup, this.bin);
        throw error;
      }
      // 发布完成后不能再回滚到可能已部分清理的备份。
      if (previous) {
        try {
          await fs.rm(backup, { recursive: true, maxRetries: 3 });
        } catch (err) {
          status.error = String(err);
        }
      }
      return status;
    } finally {
      try {
        if (created) await fs.rm(stage, { recursive: true, force: true, maxRetries: 3 });
      } finally {
        this.installing = undefined;
        this.busy = false;
      }
    }
  }

  async uninstallDriver() {
    if (!this.windows) return driverStatus('unsupported', 'Windows only');
    if (this.busy) throw Error('Driver operation in progress');
    this.busy = true;
    try {
      if (!await safeDirectory(this.root) || !await safeDirectory(this.bin) || !await stat(path.join(this.bin, binaries[0]))) {
        throw Error('No managed driver. External installations cannot be removed.');
      }
      if (process.platform === 'win32') {
        await powershell("if ((Get-Item -Force -LiteralPath $env:CUA_DIR).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unsafe driver directory' }", { CUA_DIR: this.root });
      }
      await fs.rm(this.root, { recursive: true, maxRetries: 3 });
      return await this.getDriverStatus();
    } finally {
      this.busy = false;
    }
  }
}
