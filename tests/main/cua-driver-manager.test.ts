import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CuaDriverManager, type CuaDriverManagerOptions } from '../../src/main/cua-driver-manager.js';
import { DesktopAutomationService, type DesktopAutomationBridgePort } from '../../src/main/desktop-automation-service.js';

const zip = 'test archive';
const name = 'cua-driver-rs-0.84.1-x86_64-pc-windows-msvc.zip';
const sums = createHash('sha256').update(zip).digest('hex') + '  ' + name;
let root: string;
let bin: string;
let options: CuaDriverManagerOptions;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'jsll-driver-'));
  bin = path.join(root, 'bin');
  options = {
    driverRootDir: root, platform: 'win32',
    detectExternalCandidates: () => [],
    fetchImpl: async url => String(url).endsWith('SHA256SUMS') ? new Response(sums)
      : new Response(zip, { headers: { 'content-length': String(zip.length) } }),
    extractZip: async (file, dir) => {
      expect(await fs.readFile(file, 'utf8')).toBe(zip);
      const pe = Buffer.alloc(128);
      pe.write('MZ');
      pe.writeUInt32LE(80, 60);
      pe.write('PE', 80);
      pe.writeUInt16LE(0x8664, 84);
      for (const exe of ['cua-driver.exe', 'cua-driver-uia.exe', 'cua-cursor-theme.exe']) await fs.writeFile(path.join(dir, exe), pe);
    },
    verifySignature: async () => true,
    runCommand: async (_, args) => args[0] === '--version' ? 'cua-driver 0.84.1' : 'disabled',
  };
});

afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

it('流式下载、验签、关闭遥测并仅卸载托管副本', async () => {
  const manager = new CuaDriverManager(options);
  const progress = vi.fn();
  const run = vi.spyOn(options, 'runCommand');
  expect((await manager.getDriverStatus()).state).toBe('missing');
  expect(await manager.installDriver({ onProgress: progress })).toMatchObject({
    state: 'ready_managed', version: '0.84.1', signatureValid: true, telemetryDisabled: true,
  });
  expect(progress).toHaveBeenCalledWith(expect.objectContaining({ percent: 100, downloadedBytes: zip.length }));
  expect(run).toHaveBeenCalledWith(path.join(bin, 'cua-driver.exe'), ['telemetry', 'disable']);
  expect(await fs.readdir(root)).toEqual(['bin']);
  expect((await manager.uninstallDriver()).state).toBe('missing');
  await expect(fs.stat(root)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('外部驱动先验签再运行，拒绝旧版本和外部卸载', async () => {
  const run = vi.fn(async () => '0.72.9');
  const manager = new CuaDriverManager({ ...options, detectExternalCandidates: () => [import.meta.filename],
    verifySignature: async () => false, runCommand: run });
  expect((await manager.getDriverStatus()).signatureValid).toBe(false);
  expect(run).not.toHaveBeenCalled();
  options.detectExternalCandidates = () => [import.meta.filename];
  const external = new CuaDriverManager(options);
  expect((await new CuaDriverManager({ ...options, runCommand: run }).getDriverStatus()).state).toBe('invalid');
  expect((await external.getDriverStatus()).state).toBe('ready_detected');
  await expect(external.uninstallDriver()).rejects.toThrow(/External/);
  await fs.access(import.meta.filename);
});

it('外部驱动在使用前自动关闭遥测并识别 persisted 状态', async () => {
  let telemetry = 'telemetry: enabled';
  const runCommand = vi.fn(async (_file: string, args: string[]) => {
    if (args[0] === '--version') return 'cua-driver 0.84.1';
    if (args[0] === 'telemetry' && args[1] === 'disable') {
      telemetry = 'Telemetry: disabled (source: persisted)\nInstallation ID: test-id\nRegistration recorded: true\nCurrent release recorded: false';
      return telemetry;
    }
    return telemetry;
  });
  const manager = new CuaDriverManager({
    ...options, detectExternalCandidates: () => [import.meta.filename], runCommand,
  });
  expect(await manager.getDriverStatus()).toMatchObject({ state: 'ready_detected', telemetryDisabled: true });
  expect(runCommand).toHaveBeenCalledWith(import.meta.filename, ['telemetry', 'disable']);
});

it('模糊的遥测文本不视为禁用，禁用失败就不进入就绪态', async () => {
  const manager = new CuaDriverManager({
    ...options,
    detectExternalCandidates: () => [import.meta.filename],
    runCommand: async (_, args) => args[0] === '--version' ? '0.84.1' : 'not disabled',
  });
  expect(await manager.getDriverStatus()).toMatchObject({ state: 'invalid', telemetryDisabled: false });
});

it('非 Windows 和不安全镜像不发请求', async () => {
  const fetchImpl = vi.fn();
  const manager = new CuaDriverManager({ ...options, fetchImpl });
  for (const mirrorBaseUrl of ['http://host', 'https://a:b@host', 'https://host/#']) {
    await expect(manager.installDriver({ mirrorBaseUrl })).rejects.toThrow();
  }
  expect((await new CuaDriverManager({ ...options, platform: 'linux', fetchImpl }).installDriver()).state).toBe('unsupported');
  expect(fetchImpl).not.toHaveBeenCalled();
});

it.each(['duplicate','missing','hash','size','signature','pe','telemetry','cancel'])('安装失败 %s 保留旧版并清除暂存', async reason => {
  await fs.mkdir(bin);
  await fs.writeFile(path.join(bin, 'old'), 'old');
  if (reason === 'duplicate') options.fetchImpl = async () => new Response(sums + '\n' + sums);
  if (reason === 'missing') options.fetchImpl = async () => new Response('');
  if (reason === 'hash') options.fetchImpl = async () => new Response(sums);
  if (reason === 'size') options.maxDownloadBytes = 1;
  if (reason === 'signature') options.verifySignature = async file => !file.endsWith('uia.exe');
  if (reason === 'pe') {
    const extract = options.extractZip!;
    options.extractZip = async (file, dir) => {
      await extract(file, dir);
      await fs.writeFile(path.join(dir, 'cua-driver.exe'), 'bad');
    };
  }
  if (reason === 'telemetry') options.runCommand = async (_, args) => args[0] === '--version' ? '0.84.1' : 'enabled';
  const manager = new CuaDriverManager(options);
  const controller = new AbortController();
  const task = manager.installDriver({ signal: controller.signal, onProgress: () => {
    if (reason === 'cancel') controller.abort();
  } });
  await expect(manager.installDriver()).rejects.toThrow(/in progress/);
  await expect(task).rejects.toThrow();
  expect(await fs.readdir(root)).toEqual(['bin']);
  expect(await fs.readFile(path.join(bin, 'old'), 'utf8')).toBe('old');
});

it('服务广播安装进度，按需选择新桥，卸载前释放', async () => {
  const dispose = vi.fn();
  const bridge = { dispose, selfCheck: async () => ({ available: true, runtimeVersion: null }) } as unknown as DesktopAutomationBridgePort;
  const service = new DesktopAutomationService({ driverManager: new CuaDriverManager(options), createCuaBridge: () => bridge });
  const events: number[] = [];
  service.subscribe(s => { if (s.driverStatus?.progress) events.push(s.driverStatus.progress.downloadedBytes); });
  await service.installDriver();
  expect(events).toContain(zip.length);
  expect(await service.selfCheck()).toMatchObject({ engine: 'cua-driver', driverSource: 'managed', available: true });
  await service.uninstallDriver();
  expect(dispose).toHaveBeenCalled();
  expect(service.getStatus().driverStatus?.state).toBe('missing');
  service.dispose();
});

it.skipIf(process.platform !== 'win32').each(['valid', '../escape', 'a\\..\\escape', 'C:/file', '/root', 'AGPL.txt', 'link'])(
  'Windows 原生 ZIP 检查 %s', entry => {
    const script = `
      $ErrorActionPreference='Stop'
      Add-Type -AssemblyName System.IO.Compression
      $memory = [IO.MemoryStream]::new()
      $zip = [IO.Compression.ZipArchive]::new($memory, [IO.Compression.ZipArchiveMode]::Create, $true)
      $pe = [byte[]]::new(128)
      $pe[0]=77; $pe[1]=90; $pe[60]=80; $pe[80]=80; $pe[81]=69; $pe[84]=100; $pe[85]=134
      foreach ($file in 'cua-driver.exe','cua-driver-uia.exe','cua-cursor-theme.exe') {
        $stream = $zip.CreateEntry('bin/'+$file).Open()
        $stream.Write($pe,0,$pe.Length)
        $stream.Dispose()
      }
      $extra = $zip.CreateEntry($env:TEST_ENTRY)
      if ($env:TEST_ENTRY -eq 'link') { $extra.ExternalAttributes = 0xa1ff0000 }
      $zip.Dispose()
      [Convert]::ToBase64String($memory.ToArray())
    `;
    const bytes = Buffer.from(execFileSync('powershell.exe', ['-NoProfile','-NonInteractive','-Command', script],
      { windowsHide: true, encoding: 'utf8', env: { ...process.env, TEST_ENTRY: entry } }), 'base64');
    const manifest = createHash('sha256').update(bytes).digest('hex') + '  ' + name;
    const manager = new CuaDriverManager({
      ...options, extractZip: undefined,
      fetchImpl: async url => new Response(String(url).endsWith('SHA256SUMS') ? manifest : new Uint8Array(bytes)),
    });
    const task = manager.installDriver();
    return entry === 'valid' ? expect(task).resolves.toMatchObject({ state: 'ready_managed' })
      : expect(task).rejects.toThrow(/Unsafe zip entry/);
  }, 15000,
);

it('宿主取消停滞的下载后回到缺失状态，未留下暂存', async () => {
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  options.fetchImpl = async url => String(url).endsWith('SHA256SUMS') ? new Response(sums)
    : new Response(new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array([1])); } }));
  const service = new DesktopAutomationService({ driverManager: new CuaDriverManager(options) });
  service.subscribe(status => { if (status.driverStatus?.progress) started(); });
  const task = service.installDriver();
  await ready;
  expect(service.cancelDriverInstall()).toBe(true);
  await expect(task).rejects.toMatchObject({ name: 'AbortError' });
  expect(service.getStatus().driverStatus?.state).toBe('missing');
  expect(await fs.readdir(root)).toEqual([]);
  service.dispose();
});
