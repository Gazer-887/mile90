import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import { CoreError, unsupported, validationError } from '../core/errors.js';
import { resolveCanonicalPath } from '../core/paths.js';
import type { CredentialPort } from '../core/ports.js';
import { sanitizeChildEnv } from './env-sanitizer.js';
import { validateProviderIdForPath } from './credential-desktop.js';
import { t } from '../shared/i18n/index.js';

/**
 * Windows 凭据管理器（CredMan）适配器与复合凭证端口。
 *
 * 为什么需要它：桌面端用 Electron safeStorage 加密凭证，纯 Node CLI 解不开；
 * 反过来 CLI 也没有可写的本地持久层。CredMan 是 Windows 自带的、按当前用户
 * 加密的凭据库，恰好能作为两端的公共持久镜像，让「同一数据目录」的桌面端
 * 与 CLI 共享供应商 Key，而无需把明文落到磁盘。
 *
 * 目标命名 `mile90:<scope>:<providerId>`：scope 由数据目录绝对路径的 SHA-256
 * 前 12 位派生，保证不同数据目录的凭证互相隔离；同一目录换大小写仍命中同一
 * 凭据（Windows 路径不区分大小写）。
 */
export const WIN32_DEFAULT_CREDENTIAL_TARGET_PREFIX = 'mile90';

const PROVIDER_SCOPED_TARGET_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const CRED_PERSIST_LocalMachine = 2;
const CRED_PERSIST_Enterprise = 3;

export type Win32CredentialPersist = 'localMachine' | 'enterprise';

/** 数据目录作用域：同一路径（忽略大小写）稳定命中，不同路径互不串库。 */
export function computeDataDirCredentialScope(baseDataDir: string): string {
  const normalized = resolveCanonicalPath(baseDataDir).toLowerCase();
  return crypto.createHash('sha256').update(normalized, 'utf8').digest('hex').slice(0, 12);
}

export function buildWin32CredentialTarget(input: {
  targetPrefix?: string;
  scope: string;
  providerId: string;
}): string {
  const prefix = (input.targetPrefix ?? WIN32_DEFAULT_CREDENTIAL_TARGET_PREFIX).trim();
  if (!PROVIDER_SCOPED_TARGET_PATTERN.test(prefix)) {
    throw validationError(
      t('errors.credential.win32PrefixInvalid', {
        prefix: prefix || t('errors.credential.win32EmptyPrefix'),
      }),
    );
  }
  const safeProviderId = validateProviderIdForPath(input.providerId);
  if (!/^[0-9a-f]{12}$/i.test(input.scope)) {
    throw validationError(t('errors.credential.win32ScopeInvalid'));
  }
  return `${prefix}:${input.scope}:${safeProviderId}`;
}

export interface PowerShellExecutionResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** 可注入的执行器：测试用替身即可验证参数拼装、错误脱敏与往返逻辑。 */
export type PowerShellRunner = (
  script: string,
  stdinPayload: string | undefined,
  timeoutMs: number,
) => Promise<PowerShellExecutionResult>;

function encodePowerShellCommand(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
}

const DEFAULT_POWERSHELL_TIMEOUT_MS = 20_000;

function defaultPowerShellRunner(
  script: string,
  stdinPayload: string | undefined,
  timeoutMs: number,
): Promise<PowerShellExecutionResult> {
  return new Promise((resolve) => {
    const child = execFile(
      path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodePowerShellCommand(script)],
      {
        windowsHide: true,
        timeout: timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
        encoding: 'utf8',
        // 不把调用方环境里的 API Key 带进子进程；PowerShell 只需要系统基础变量。
        env: sanitizeChildEnv({ sourceEnv: process.env }),
      },
      (error, stdout, stderr) => {
        const errCode =
          error && typeof (error as NodeJS.ErrnoException).code === 'number'
            ? (error as NodeJS.ErrnoException).code
            : error
              ? 1
              : 0;
        resolve({
          code: typeof errCode === 'number' ? errCode : 1,
          stdout: typeof stdout === 'string' ? stdout : '',
          stderr: typeof stderr === 'string' ? stderr : '',
        });
      },
    );
    // 子进程提前退出时，写端可能异步报 EPIPE。执行结果由 execFile 回调统一处理。
    child.stdin?.on('error', () => {});
    child.stdin?.end(stdinPayload ?? '');
  });
}

const credManCSharp = (presenceOnly: boolean) => String.raw`
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class Mile90CredMan
{
    private const uint CRED_TYPE_GENERIC = 1;
    private const int ERROR_NOT_FOUND = 1168;

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct CREDENTIAL
    {
        public uint Flags;
        public uint Type;
        public IntPtr TargetName;
        public IntPtr Comment;
        public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
        public uint CredentialBlobSize;
        public IntPtr CredentialBlob;
        public uint Persist;
        public uint AttributeCount;
        public IntPtr Attributes;
        public IntPtr TargetAlias;
        public IntPtr UserName;
    }

    [DllImport("advapi32.dll", EntryPoint = "CredReadW", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CredRead(string target, uint type, uint reservedFlag, out IntPtr credentialPtr);

    [DllImport("advapi32.dll", EntryPoint = "CredWriteW", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CredWrite(ref CREDENTIAL credential, uint flags);

    [DllImport("advapi32.dll", EntryPoint = "CredDeleteW", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CredDelete(string target, uint type, uint flags);

    [DllImport("advapi32.dll", EntryPoint = "CredFree", SetLastError = true)]
    private static extern void CredFree(IntPtr buffer);

    public static string Read(string target)
    {
        IntPtr ptr;
        if (!CredRead(target, CRED_TYPE_GENERIC, 0, out ptr))
        {
            int err = Marshal.GetLastWin32Error();
            if (err == ERROR_NOT_FOUND) { return ""; }
            throw new Exception("CredReadW failed with Win32 error " + err.ToString());
        }
        try
        {
            CREDENTIAL cred = (CREDENTIAL)Marshal.PtrToStructure(ptr, typeof(CREDENTIAL));
            if (cred.CredentialBlobSize == 0) { return ""; }
            ${presenceOnly ? 'return "AQ==";' : `byte[] blob = new byte[cred.CredentialBlobSize];
            Marshal.Copy(cred.CredentialBlob, blob, 0, (int)cred.CredentialBlobSize);
            return Convert.ToBase64String(blob);`}
        }
        finally
        {
            CredFree(ptr);
        }
    }

    public static void Write(string target, byte[] secret, uint persist)
    {
        IntPtr targetPtr = Marshal.StringToCoTaskMemUni(target);
        IntPtr userPtr = Marshal.StringToCoTaskMemUni("mile90");
        IntPtr blobPtr = Marshal.AllocHGlobal(secret.Length);
        try
        {
            Marshal.Copy(secret, 0, blobPtr, secret.Length);
            CREDENTIAL cred = new CREDENTIAL();
            cred.Type = CRED_TYPE_GENERIC;
            cred.TargetName = targetPtr;
            cred.UserName = userPtr;
            cred.CredentialBlobSize = (uint)secret.Length;
            cred.CredentialBlob = blobPtr;
            cred.Persist = persist;
            if (!CredWrite(ref cred, 0))
            {
                int err = Marshal.GetLastWin32Error();
                throw new Exception("CredWriteW failed with Win32 error " + err.ToString());
            }
        }
        finally
        {
            if (blobPtr != IntPtr.Zero) { Marshal.FreeHGlobal(blobPtr); }
            if (userPtr != IntPtr.Zero) { Marshal.FreeCoTaskMem(userPtr); }
            if (targetPtr != IntPtr.Zero) { Marshal.FreeCoTaskMem(targetPtr); }
        }
    }

    public static void Delete(string target)
    {
        if (CredDelete(target, CRED_TYPE_GENERIC, 0)) { return; }
        int err = Marshal.GetLastWin32Error();
        if (err == ERROR_NOT_FOUND) { return; }
        throw new Exception("CredDeleteW failed with Win32 error " + err.ToString());
    }
}
`.trim();

type CredManAction = 'probe' | 'read' | 'write' | 'delete' | 'migrate';

function buildCredManScript(input: {
  action: CredManAction;
  target: string;
  persistValue?: number;
  legacyPath?: string;
}): string {
  const targetBase64 = Buffer.from(input.target, 'utf8').toString('base64');
  const write = `[Mile90CredMan]::Write($target, [System.Text.Encoding]::UTF8.GetBytes($secret), ${input.persistValue ?? CRED_PERSIST_LocalMachine})`;
  const readResult = [
    "if ([string]::IsNullOrEmpty($b64)) { [Console]::Out.WriteLine('MISS') }",
    "else { [Console]::Out.WriteLine('FOUND ' + $b64) }",
  ];
  const legacyPathBase64 = Buffer.from(input.legacyPath ?? '').toString('base64');
  const actionBody = {
    probe: ['$b64 = [Mile90CredMan]::Read($target)', ...readResult],
    read: ['$b64 = [Mile90CredMan]::Read($target)', ...readResult],
    write: [
      '$secret = [Console]::In.ReadToEnd()',
      '$secret = $secret.TrimEnd([char[]](13, 10))',
      "if ($secret.Length -eq 0) { throw 'Empty credential secret' }",
      write,
      "[Console]::Out.WriteLine('OK')",
    ],
    delete: [
      '[Mile90CredMan]::Delete($target)',
      "[Console]::Out.WriteLine('OK')",
    ],
    migrate: [
      '$secret = [Console]::In.ReadToEnd()',
      `$legacyPath = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${legacyPathBase64}'))`,
      '$b64 = [Mile90CredMan]::Read($target)',
      'if ([string]::IsNullOrEmpty($b64) -and [System.IO.File]::Exists($legacyPath)) {',
      `  ${write}`,
      '  $b64 = [System.Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($secret))',
      '}',
      ...readResult,
    ],
  }[input.action];
  // 迁移会先解密旧文件再进入 helper。锁内重查目标和旧文件，避免覆盖 CLI 的并发更新或撤销。
  const guardedAction = input.action === 'read' || input.action === 'probe' ? actionBody : [
    "$mutex = [System.Threading.Mutex]::new($false, ('Global\\' + $target.ToLowerInvariant()))",
    '$locked = $false',
    'try {',
    '  try { $locked = $mutex.WaitOne(5000) } catch [System.Threading.AbandonedMutexException] { $locked = $true }',
    "  if (-not $locked) { throw 'Credential write lock timed out' }",
    ...actionBody.map((line) => '  ' + line),
    '} finally {',
    '  if ($locked) { $mutex.ReleaseMutex() }',
    '  $mutex.Dispose()',
    '}',
  ];

  return [
    "$ErrorActionPreference = 'Stop'",
    '[Console]::InputEncoding = [System.Text.Encoding]::UTF8',
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    `$target = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${targetBase64}'))`,
    "$source = @'",
    credManCSharp(input.action === 'probe'),
    "'@",
    'Add-Type -TypeDefinition $source -Language CSharp',
    'try {',
    ...guardedAction.map((line) => `  ${line}`),
    '} catch {',
    '  [Console]::Error.WriteLine($_.Exception.Message)',
    '  exit 1',
    '}',
    '',
  ].join('\n');
}

function actionLabel(action: CredManAction): string {
  const key = {
    probe: 'errors.credential.win32ActionRead',
    read: 'errors.credential.win32ActionRead',
    write: 'errors.credential.win32ActionWrite',
    delete: 'errors.credential.win32ActionDelete',
    migrate: 'errors.credential.win32ActionMigrate',
  }[action] as
    | 'errors.credential.win32ActionRead'
    | 'errors.credential.win32ActionWrite'
    | 'errors.credential.win32ActionDelete'
    | 'errors.credential.win32ActionMigrate';
  return t(key);
}

export const WIN32_CREDMAN_FAILURE_DETAIL = 'win32-credman-operation-failed';

function credManFailure(
  action: CredManAction,
  target: string,
  code: number | null = null,
): CoreError {
  const label = actionLabel(action);
  // helper 的输出流可能含原始凭证或 Base64。对外只报告操作与退出码。
  return new CoreError(
    'UNSUPPORTED',
    t('errors.credential.win32CredManFailed', {
      action: label,
      target,
      codeSuffix: code === null ? '' : t('errors.credential.win32CredManExitCode', { code }),
    }),
    { recoverable: false, detail: WIN32_CREDMAN_FAILURE_DETAIL },
  );
}

export interface Win32CredManCredentialPortOptions {
  baseDataDir: string;
  /** 显式作用域；缺省由 baseDataDir 派生。 */
  scope?: string;
  /** 测试可用独立前缀，避免与真实凭据混淆。 */
  targetPrefix?: string;
  persist?: Win32CredentialPersist;
  /** 平台覆盖，仅测试使用。 */
  platform?: NodeJS.Platform;
  runner?: PowerShellRunner;
  timeoutMs?: number;
}

/**
 * 基于 Windows 凭据管理器（advapi32 CredReadW/CredWriteW/CredDeleteW）的凭证端口。
 *
 * 非 Windows 平台：读取一律视作未配置，写入/删除给出明确 UNSUPPORTED，
 * 让复合端口可以安全地把本端口当作「可读镜像」拼装。
 * 密钥只经 stdin 送入 PowerShell，不出现在命令行参数与错误信息里。
 */
export class Win32CredManCredentialPort implements CredentialPort {
  readonly scope: string;
  private readonly targetPrefix: string;
  private readonly persistValue: number;
  private readonly platform: NodeJS.Platform;
  private readonly runner: PowerShellRunner;
  private readonly timeoutMs: number;

  constructor(options: Win32CredManCredentialPortOptions) {
    if (!options.baseDataDir || !options.baseDataDir.trim()) {
      throw validationError(t('errors.credential.win32BaseDirRequired'));
    }
    this.scope = options.scope ?? computeDataDirCredentialScope(options.baseDataDir);
    this.targetPrefix = (options.targetPrefix ?? WIN32_DEFAULT_CREDENTIAL_TARGET_PREFIX).trim();
    if (!PROVIDER_SCOPED_TARGET_PATTERN.test(this.targetPrefix)) {
      throw validationError(
        t('errors.credential.win32PrefixInvalid', {
          prefix: this.targetPrefix || t('errors.credential.win32EmptyPrefix'),
        }),
      );
    }
    if (!/^[0-9a-f]{12}$/i.test(this.scope)) {
      throw validationError(t('errors.credential.win32ScopeInvalid'));
    }
    this.persistValue =
      options.persist === 'enterprise' ? CRED_PERSIST_Enterprise : CRED_PERSIST_LocalMachine;
    this.platform = options.platform ?? process.platform;
    this.runner = options.runner ?? defaultPowerShellRunner;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_POWERSHELL_TIMEOUT_MS;
  }

  isSupported(): boolean {
    return this.platform === 'win32';
  }

  targetNameFor(providerId: string): string {
    return buildWin32CredentialTarget({
      targetPrefix: this.targetPrefix,
      scope: this.scope,
      providerId,
    });
  }

  private assertSupported(action: CredManAction): void {
    if (!this.isSupported()) {
      throw unsupported(
        t('errors.credential.win32UnsupportedPlatform', {
          action: actionLabel(action),
          platform: this.platform,
        }),
      );
    }
  }

  private async run(action: CredManAction, providerId: string, secret?: string, legacyPath?: string): Promise<string> {
    const target = this.targetNameFor(providerId);
    const script = buildCredManScript({
      action,
      target,
      persistValue: this.persistValue,
      legacyPath,
    });
    let result: PowerShellExecutionResult;
    try {
      result = await this.runner(script, secret, this.timeoutMs);
    } catch {
      throw credManFailure(action, target);
    }
    if (result.code !== 0) {
      throw credManFailure(action, target, result.code);
    }
    return result.stdout.trim();
  }

  async hasKey(providerId: string): Promise<boolean> {
    if (!this.isSupported()) return false;
    // 探测脚本只检查 CredentialBlobSize 并返回固定标记，不复制密钥字节。
    const result = await this.run('probe', providerId);
    if (result === 'MISS') return false;
    if (/^FOUND [A-Za-z0-9+/]+={0,2}$/.test(result)) return true;
    throw credManFailure('probe', this.targetNameFor(providerId));
  }

  async getKey(providerId: string): Promise<string | null> {
    if (!this.isSupported()) {
      return null;
    }
    return this.decodeReadOutput(await this.run('read', providerId), providerId);
  }

  async migrateKey(providerId: string, apiKey: string, legacyPath: string): Promise<string | null> {
    this.assertSupported('migrate');
    return this.decodeReadOutput(await this.run('migrate', providerId, apiKey, legacyPath), providerId);
  }

  private decodeReadOutput(out: string, providerId: string): string | null {
    if (out === 'MISS') {
      return null;
    }
    const match = /^FOUND ([A-Za-z0-9+/]+={0,2})$/.exec(out);
    const encoded = match?.[1];
    if (encoded) {
      const blob = Buffer.from(encoded, 'base64');
      if (blob.length > 0 && blob.toString('base64') === encoded) return blob.toString('utf8');
    }
    throw credManFailure('read', this.targetNameFor(providerId));
  }

  async setKey(providerId: string, apiKey: string): Promise<void> {
    this.assertSupported('write');
    if (typeof apiKey !== 'string' || apiKey.trim().length === 0) {
      throw validationError(t('errors.credential.win32ApiKeyEmpty'));
    }
    const out = await this.run('write', providerId, apiKey.trim());
    if (out !== 'OK') {
      throw credManFailure('write', this.targetNameFor(providerId));
    }
  }

  async deleteKey(providerId: string): Promise<void> {
    this.assertSupported('delete');
    const out = await this.run('delete', providerId);
    if (out !== 'OK') {
      throw credManFailure('delete', this.targetNameFor(providerId));
    }
  }
}

/** Win32 两端共用一份凭证。只有桌面可以解密并迁移旧文件，两端都可清理旧副本。 */
export class SharedWin32CredentialPort implements CredentialPort {
  constructor(
    private readonly store: Win32CredManCredentialPort,
    private readonly legacy: Pick<CredentialPort, 'deleteKey'> & {
      hasKey?: CredentialPort['hasKey'];
      getKey?: CredentialPort['getKey'];
      legacyPathFor?: (providerId: string) => string;
    },
  ) {}

  async hasKey(providerId: string): Promise<boolean> {
    if (this.legacy.hasKey) {
      // 列表探测只查旧文件是否存在，迁移留给真正的读取；单条旧副本探测异常按不存在处理，避免整页列表失败。
      if (await this.store.hasKey(providerId)) return true;
      try {
        return await this.legacy.hasKey(providerId);
      } catch {
        return false;
      }
    }
    return (await this.getKey(providerId)) !== null;
  }

  async getKey(providerId: string): Promise<string | null> {
    const current = await this.store.getKey(providerId);
    if (current !== null || !this.legacy.getKey || !this.legacy.legacyPathFor) return current;
    const previous = await this.legacy.getKey(providerId);
    if (previous === null) return null;
    let migrated: string | null;
    try {
      migrated = await this.store.migrateKey(providerId, previous, this.legacy.legacyPathFor(providerId));
    } catch {
      // 迁移可重试，旧凭证在系统库写入成功之前继续可用。
      return previous;
    }
    if (migrated !== null) await this.legacy.deleteKey(providerId).catch(() => {});
    return migrated;
  }

  async setKey(providerId: string, apiKey: string): Promise<void> {
    await this.store.setKey(providerId, apiKey);
    await this.legacy.deleteKey(providerId);
  }

  async deleteKey(providerId: string): Promise<void> {
    // 先清旧副本，避免系统库删除后桌面再次迁移旧密钥。
    await this.legacy.deleteKey(providerId);
    await this.store.deleteKey(providerId);
  }
}

export interface CompositeCredentialPortOptions {
  /** 按优先级排列的读取源；前一个读不到才看后一个。 */
  readPorts: readonly CredentialPort[];
  /** 主写存储；缺省时写入/删除直接报 UNSUPPORTED。 */
  writePort?: CredentialPort | null;
  /** 主写成功后尽力同步的镜像（失败不阻断主流程）。 */
  mirrorPorts?: readonly CredentialPort[];
  /** 镜像失败观察钩子；默认静默。 */
  onMirrorError?: (error: unknown, operation: 'set' | 'delete') => void;
}

/**
 * 复合凭证端口：读取按顺序回退，写入落主存储并尽力同步镜像。
 *
 * 读取失败一律当作「该源没有此键」继续找下一个：镜像/加密层故障不能让
 * 桌面端启动或保存凭证直接崩掉。写入以主存储为准，主存储失败即失败；
 * 镜像只是冗余，失败回调观察、不影响调用方。
 */
export class CompositeCredentialPort implements CredentialPort {
  private readonly readPorts: readonly CredentialPort[];
  private readonly writePort: CredentialPort | null;
  private readonly mirrorPorts: readonly CredentialPort[];
  private readonly onMirrorError?: (error: unknown, operation: 'set' | 'delete') => void;

  constructor(options: CompositeCredentialPortOptions) {
    if (options.readPorts.length === 0 && !options.writePort) {
      throw validationError(t('errors.credential.compositeNeedStore'));
    }
    this.readPorts = [...options.readPorts];
    this.writePort = options.writePort ?? null;
    this.mirrorPorts = [...(options.mirrorPorts ?? [])];
    this.onMirrorError = options.onMirrorError;
  }

  private async readFirst<T>(
    probe: (port: CredentialPort) => Promise<T>,
    isHit: (value: T) => boolean,
    missValue: T,
  ): Promise<T> {
    for (const port of this.readPorts) {
      try {
        const value = await probe(port);
        if (isHit(value)) {
          return value;
        }
      } catch {
        // 读取源故障按「没有此键」处理，不能让镜像拖垮主流程。
      }
    }
    return missValue;
  }

  async hasKey(providerId: string): Promise<boolean> {
    return this.readFirst(
      (port) => port.hasKey(providerId),
      (value) => value === true,
      false,
    );
  }

  async getKey(providerId: string): Promise<string | null> {
    return this.readFirst(
      (port) => port.getKey(providerId),
      (value) => value !== null,
      null,
    );
  }

  async setKey(providerId: string, apiKey: string): Promise<void> {
    if (!this.writePort) {
      throw unsupported(t('errors.credential.compositeWriteUnsupported'));
    }
    await this.writePort.setKey(providerId, apiKey);
    for (const mirror of this.mirrorPorts) {
      try {
        await mirror.setKey(providerId, apiKey);
      } catch (error) {
        this.onMirrorError?.(error, 'set');
      }
    }
  }

  async deleteKey(providerId: string): Promise<void> {
    if (!this.writePort) {
      throw unsupported(t('errors.credential.compositeDeleteUnsupported'));
    }
    await this.writePort.deleteKey(providerId);
    for (const mirror of this.mirrorPorts) {
      try {
        await mirror.deleteKey(providerId);
      } catch (error) {
        this.onMirrorError?.(error, 'delete');
      }
    }
  }
}
