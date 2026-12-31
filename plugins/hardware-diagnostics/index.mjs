import { execFileSync, spawn } from 'node:child_process';
import { lstat, open, opendir, readFile, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { TextDecoder } from 'node:util';

const { AbortController, AbortSignal } = globalThis;

const MAX_BUFFER = 256 * 1024;
const MAX_SNAPSHOTS = 64;
const INVENTORY_ERROR = '暂时无法读取 Windows 硬件信息，请重试。';
const UNAVAILABLE = '未公开此项';
const SMART_UNAVAILABLE = '未公开此项（需管理员权限读取完整 SMART 温度/损耗计数）';
const SMART_FIELDS = {
  life: '剩余寿命',
  temperature: '温度',
  poweronhours: '通电时长',
  poweroncount: '通电次数',
  hostwrites: '主机写入量',
  hostreads: '主机读取量',
  healthstatus: '健康状态',
};
const CDI_HEALTH_STATES = { 0: '未知', 1: '良好', 2: '警告', 3: '异常' };
const SMART_UNITS = {
  life: '%', temperature: ' °C', poweronhours: ' 小时', poweroncount: ' 次', hostwrites: ' GB', hostreads: ' GB',
};
const MEDIA_TYPES = { 0: '未指定', 3: '机械硬盘', 4: '固态硬盘', 5: '存储级内存' };
const BUS_TYPES = {
  1: 'SCSI', 2: 'ATAPI', 3: 'ATA', 4: 'IEEE 1394', 5: 'SSA', 6: '光纤通道',
  7: 'USB', 8: 'RAID', 9: 'iSCSI', 10: 'SAS', 11: 'SATA', 12: 'SD', 13: 'MMC',
  14: '虚拟', 15: '文件虚拟磁盘', 16: '存储空间', 17: 'NVMe', 18: 'SCM', 19: 'UFS',
};
const HEALTH_STATES = { 0: '正常', 1: '警告', 2: '异常', 5: '未知' };
const OPERATIONAL_STATES = {
  0: '未知', 1: '其他', 2: '正常', 3: '性能下降', 4: '压力过高', 5: '预示故障',
  6: '错误', 7: '不可恢复错误', 8: '正在启动', 9: '正在停止', 10: '已停止', 11: '服务中',
  12: '无连接', 13: '通信中断', 14: '已中止', 15: '休眠', 16: '辅助实体出错',
  17: '完成', 18: '电源模式', 19: '正在迁移',
};

// 三类查询各自在独立 PowerShell 作业里带自己的超时执行，任何一类失败都只影响该类。
// 以字符串传输 64 位容量，避免 PowerShell 转换时改变数值类型。
const INVENTORY_SCRIPT = String.raw`
$env:PSModulePath = [IO.Path]::Combine($PSHOME, 'Modules')
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$result = @{ physicalDisks = $null; logicalDisks = $null; graphics = $null; cdiInstalls = $null; collectorTimeouts = @() }
$collectors = @{
  physicalDisks = {
    Get-CimInstance -Namespace root/Microsoft/Windows/Storage -ClassName MSFT_PhysicalDisk |
      Select-Object FriendlyName, MediaType, BusType, HealthStatus, OperationalStatus,
        @{Name='Size';Expression={ if ($null -ne $_.Size) { [string]$_.Size } }}
  }
  logicalDisks = {
    Get-CimInstance -ClassName Win32_LogicalDisk -Filter 'DriveType=3' |
      Select-Object DeviceID, VolumeName,
        @{Name='Size';Expression={ if ($null -ne $_.Size) { [string]$_.Size } }},
        @{Name='FreeSpace';Expression={ if ($null -ne $_.FreeSpace) { [string]$_.FreeSpace } }}
  }
  graphics = {
    Get-ItemProperty -Path 'HKLM:\SYSTEM\CurrentControlSet\Control\Class\{4d36e968-e325-11ce-bfc1-08002be10318}\[0-9][0-9][0-9][0-9]' |
      Where-Object { $_.MatchingDeviceId -match '^pci\\ven_(?!1414|15ad|80ee|1af4|1234|1b36|1ab8|5853)[0-9a-f]{4}&' } |
      ForEach-Object {
        $memory = $_.'HardwareInformation.qwMemorySize'
        if ($memory -is [long] -and $memory -lt 0) { $memory = [BitConverter]::ToUInt64([BitConverter]::GetBytes($memory), 0) }
        [PSCustomObject]@{ Name = $_.DriverDesc; MemoryBytes = if ($null -ne $memory) { [string]$memory } }
      }
  }
}
$jobs = @{}
foreach ($name in @($collectors.Keys)) {
  try { $jobs[$name] = Start-Job -ScriptBlock $collectors[$name] } catch {}
}
if ($jobs.Count -gt 0) {
  Wait-Job -Job @($jobs.Values) -Timeout 3 | Out-Null
  foreach ($name in @($jobs.Keys)) {
    $job = $jobs[$name]
    if ($job.State -eq 'Completed') {
      try { $result[$name] = @(Receive-Job -Job $job -ErrorAction SilentlyContinue) } catch {}
    } else {
      $result.collectorTimeouts += $name
    }
    try { Stop-Job -Job $job -ErrorAction SilentlyContinue } catch {}
    try { Remove-Job -Job $job -Force -ErrorAction SilentlyContinue } catch {}
  }
}
try {
  $result.cdiInstalls = @(
    @(
      'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*',
      'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*',
      'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*'
    ) | ForEach-Object {
      Get-ItemProperty -Path $_ -ErrorAction SilentlyContinue
    } | Where-Object {
      $_.DisplayName -match 'CrystalDiskInfo'
    } | ForEach-Object {
      [PSCustomObject]@{
        DisplayName = [string]$_.DisplayName
        InstallLocation = [string]$_.InstallLocation
        DisplayIcon = [string]$_.DisplayIcon
      }
    }
  )
} catch {}
$result | ConvertTo-Json -Depth 4 -Compress
`;

/** 单类回退查询：仅在合并脚本超时或返回损坏数据时启用，各自独立超时。 */
const COLLECTOR_SCRIPTS = {
  physicalDisks: String.raw`
$env:PSModulePath = [IO.Path]::Combine($PSHOME, 'Modules')
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
@(Get-CimInstance -Namespace root/Microsoft/Windows/Storage -ClassName MSFT_PhysicalDisk |
  Select-Object FriendlyName, MediaType, BusType, HealthStatus, OperationalStatus,
    @{Name='Size';Expression={ if ($null -ne $_.Size) { [string]$_.Size } }}) | ConvertTo-Json -Depth 4 -Compress
`,
  logicalDisks: String.raw`
$env:PSModulePath = [IO.Path]::Combine($PSHOME, 'Modules')
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
@(Get-CimInstance -ClassName Win32_LogicalDisk -Filter 'DriveType=3' |
  Select-Object DeviceID, VolumeName,
    @{Name='Size';Expression={ if ($null -ne $_.Size) { [string]$_.Size } }},
    @{Name='FreeSpace';Expression={ if ($null -ne $_.FreeSpace) { [string]$_.FreeSpace } }}) | ConvertTo-Json -Depth 4 -Compress
`,
  graphics: String.raw`
$env:PSModulePath = [IO.Path]::Combine($PSHOME, 'Modules')
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
@(Get-ItemProperty -Path 'HKLM:\SYSTEM\CurrentControlSet\Control\Class\{4d36e968-e325-11ce-bfc1-08002be10318}\[0-9][0-9][0-9][0-9]' |
  Where-Object { $_.MatchingDeviceId -match '^pci\\ven_(?!1414|15ad|80ee|1af4|1234|1b36|1ab8|5853)[0-9a-f]{4}&' } |
  ForEach-Object {
    $memory = $_.'HardwareInformation.qwMemorySize'
    if ($memory -is [long] -and $memory -lt 0) { $memory = [BitConverter]::ToUInt64([BitConverter]::GetBytes($memory), 0) }
    [PSCustomObject]@{ Name = $_.DriverDesc; MemoryBytes = if ($null -ne $memory) { [string]$memory } }
  }) | ConvertTo-Json -Depth 4 -Compress
`,
};

const COLLECTOR_TIMEOUT_MS = 2000;
const INVENTORY_TIMEOUT_MS = 6000;

let context;
let lifetime = new AbortController();
const activeChildren = new Set();

export function activate(pluginContext) {
  context = pluginContext;
  if (lifetime.signal.aborted) lifetime = new AbortController();
}

export function deactivate() {
  context = undefined;
  lifetime.abort(new Error('硬件体检已停用。'));
  for (const stop of activeChildren) stop();
}

function windowsRoot() {
  return [process.env.SystemRoot, process.env.WINDIR].find((value) => value && isLocalAbsolute(value)) ?? 'C:\\Windows';
}

function windowsTool(...parts) {
  return path.join(windowsRoot(), 'System32', ...parts);
}

function windowsProcessOptions(file) {
  const root = windowsRoot();
  // libuv 会自动补入部分 Windows 变量。显式清空这些字段，避免继承用户路径和身份信息。
  const env = {
    SystemRoot: root, WINDIR: root, TEMP: '', TMP: '', PATH: '',
    HOMEDRIVE: '', HOMEPATH: '', LOGONSERVER: '', SYSTEMDRIVE: '', USERDOMAIN: '', USERNAME: '', USERPROFILE: '',
  };
  for (const key of ['TEMP', 'TMP']) {
    const directory = process.env[key];
    if (directory && isLocalAbsolute(directory)) env[key] = directory;
  }
  const executable = path.basename(file).toLowerCase();
  if (executable === 'powershell.exe') {
    // Windows PowerShell 5.1 启动需要非空的配置目录，这里只提供系统目录。
    env.USERPROFILE = root;
    env.PSModulePath = path.join(path.dirname(file), 'Modules');
  }
  const programFiles = process.env.ProgramFiles;
  // NVIDIA 的 NVML 初始化需要标准安装目录，其他进程无需该变量。
  if (executable === 'nvidia-smi.exe' && programFiles && isLocalAbsolute(programFiles)) {
    env.ProgramFiles = programFiles;
  }
  return { cwd: path.dirname(file), env, windowsHide: true };
}

function killTree(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  try {
    const taskkill = windowsTool('taskkill.exe');
    execFileSync(taskkill, ['/PID', String(child.pid), '/T', '/F'], {
      ...windowsProcessOptions(taskkill),
      timeout: 1000,
      stdio: 'ignore',
    });
  } catch {
    child.kill('SIGKILL');
  }
}

function runProbe(file, args, timeoutMs, signal) {
  signal.throwIfAborted();
  return new Promise((resolve) => {
    const child = spawn(file, args, { ...windowsProcessOptions(file), stdio: ['ignore', 'pipe', 'pipe'] });
    const output = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stopped = false;

    function stop() {
      if (stopped) return;
      stopped = true;
      killTree(child);
      // 子孙进程继承管道时，销毁本端管道以免等不到 close。
      child.stdout.destroy();
      child.stderr.destroy();
    }

    const timer = setTimeout(stop, timeoutMs);
    activeChildren.add(stop);
    signal.addEventListener('abort', stop, { once: true });
    child.once('error', stop);
    child.once('close', (code) => {
      clearTimeout(timer);
      activeChildren.delete(stop);
      signal.removeEventListener('abort', stop);
      resolve(!stopped && code === 0 ? Buffer.concat(output).toString('utf8') : null);
    });
    child.stdout.on('data', (chunk) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_BUFFER) stop();
      else output.push(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderrBytes += chunk.length;
      if (stderrBytes > MAX_BUFFER) stop();
    });
  });
}

function normalizeInventory(raw) {
  return {
    physicalDisks: Array.isArray(raw?.physicalDisks) ? raw.physicalDisks : null,
    logicalDisks: Array.isArray(raw?.logicalDisks) ? raw.logicalDisks : null,
    graphics: Array.isArray(raw?.graphics) ? raw.graphics : null,
    cdiInstalls: Array.isArray(raw?.cdiInstalls) ? raw.cdiInstalls : null,
    collectorTimeouts: Array.isArray(raw?.collectorTimeouts)
      ? raw.collectorTimeouts.filter((name) => INVENTORY_COLLECTORS.includes(name))
      : [],
  };
}

const INVENTORY_COLLECTORS = ['physicalDisks', 'logicalDisks', 'graphics'];

function hasInventoryData(inventory) {
  return Boolean(inventory) && Object.entries(inventory)
    .some(([key, value]) => key !== 'cdiInstalls' && key !== 'collectorTimeouts' && value !== null);
}

function parseCollectorOutput(output) {
  if (output === null) return null;
  const trimmed = output.trim();
  if (!trimmed) return [];
  try {
    const parsed = JSON.parse(trimmed);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return null;
  }
}

/**
 * 合并脚本超时/损坏时的单类回退：三个收集器各自独立超时并行执行，
 * 任何一类返回数据都保留，其余保持 null，而不是整次查询一起丢弃。
 */
async function readInventoryFallback(signal, names = INVENTORY_COLLECTORS) {
  const executable = windowsTool('WindowsPowerShell', 'v1.0', 'powershell.exe');
  const selected = names.filter((name) => INVENTORY_COLLECTORS.includes(name));
  if (selected.length === 0) return { physicalDisks: null, logicalDisks: null, graphics: null, cdiInstalls: null, collectorTimeouts: [] };
  const settled = await Promise.allSettled(selected.map((name) => runProbe(
    executable,
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', COLLECTOR_SCRIPTS[name]],
    COLLECTOR_TIMEOUT_MS,
    signal,
  )));
  signal.throwIfAborted();
  const inventory = { physicalDisks: null, logicalDisks: null, graphics: null, cdiInstalls: null, collectorTimeouts: [] };
  for (let index = 0; index < selected.length; index += 1) {
    const result = settled[index];
    inventory[selected[index]] = result.status === 'fulfilled' ? parseCollectorOutput(result.value) : null;
  }
  return inventory;
}

async function readInventory(signal) {
  const output = await runProbe(
    windowsTool('WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', INVENTORY_SCRIPT],
    INVENTORY_TIMEOUT_MS,
    signal,
  );
  signal.throwIfAborted();
  let raw = null;
  try {
    raw = JSON.parse(output?.trim());
  } catch {
    // 查询超时、退出或返回损坏数据时，改用单类回退。
  }
  if (raw && typeof raw === 'object') {
    const inventory = normalizeInventory(raw);
    const timedOut = inventory.collectorTimeouts.filter((name) => inventory[name] === null);
    if (timedOut.length > 0) {
      // 作业级超时只补跑超时的收集器，已完成的分类结果原样保留。
      const fallback = await readInventoryFallback(signal, timedOut);
      signal.throwIfAborted();
      for (const name of timedOut) inventory[name] = fallback[name];
    }
    // 空数组代表查到了零条记录，只有三类均不可用时才算整次查询失败。
    if (hasInventoryData(inventory)) return inventory;
    throw new Error(INVENTORY_ERROR);
  }
  const fallback = await readInventoryFallback(signal);
  signal.throwIfAborted();
  if (hasInventoryData(fallback)) return fallback;
  throw new Error(INVENTORY_ERROR);
}

async function readNvidia(signal) {
  // 仅查驱动的标准安装位置，避免从工作目录或用户提供的目录运行同名程序。
  const candidates = [windowsTool('nvidia-smi.exe')];
  const programFiles = process.env.ProgramFiles;
  if (programFiles && isLocalAbsolute(programFiles)) {
    candidates.push(path.join(programFiles, 'NVIDIA Corporation', 'NVSMI', 'nvidia-smi.exe'));
  }
  for (const executable of candidates) {
    signal.throwIfAborted();
    try {
      if (!(await lstat(executable)).isFile() || !pathsEqual(await realpath(executable), executable)) continue;
    } catch {
      continue;
    }
    const output = await runProbe(executable, ['--query-gpu=name,temperature.gpu', '--format=csv,noheader,nounits'], 2500, signal);
    signal.throwIfAborted();
    return (output ?? '').split(/\r?\n/).flatMap((line) => {
      const comma = line.lastIndexOf(',');
      if (comma <= 0) return [];
      const name = line.slice(0, comma).trim().replace(/^"|"$/g, '');
      const temperature = line.slice(comma + 1).trim();
      return name ? [{ name, temperature: /^\d{1,3}$/.test(temperature) ? `${temperature} °C` : null }] : [];
    });
  }
  return [];
}

const LABEL_KEYS = {
  '处理器': 'main.pluginHardwareCpu',
  '内存': 'main.pluginHardwareMemory',
  '显卡与显存': 'main.pluginHardwareGraphics',
  '物理硬盘': 'main.pluginHardwarePhysicalDisks',
  '磁盘卷': 'main.pluginHardwareVolumes',
  '硬盘健康快照': 'main.pluginHardwareSmart',
  '型号': 'main.pluginHardwareModel',
  '逻辑处理器': 'main.pluginHardwareLogicalProcessors',
  '总容量': 'main.pluginHardwareTotalCapacity',
  '当前可用': 'main.pluginHardwareAvailable',
  '专用显存': 'main.pluginHardwareDedicatedVram',
  '温度': 'main.pluginHardwareTemperature',
  '数量': 'main.pluginHardwareCount',
  '介质类型': 'main.pluginHardwareMediaType',
  '连接方式': 'main.pluginHardwareBusType',
  '健康状态': 'main.pluginHardwareHealth',
  '运行状态': 'main.pluginHardwareOperationalStatus',
  '容量': 'main.pluginHardwareCapacity',
  '卷名': 'main.pluginHardwareVolumeName',
  '可用空间': 'main.pluginHardwareFreeSpace',
  '来源': 'main.pluginHardwareSource',
  '剩余寿命': 'main.pluginHardwareLife',
  '通电时长': 'main.pluginHardwarePowerOnHours',
  '通电次数': 'main.pluginHardwarePowerOnCount',
  '主机写入量': 'main.pluginHardwareHostWrites',
  '主机读取量': 'main.pluginHardwareHostReads',
};

function section(id, title, rows, titleMeta = {}) {
  return {
    id,
    title,
    ...(titleMeta.titleKey ? { titleKey: titleMeta.titleKey } : {}),
    ...(titleMeta.titleParams ? { titleParams: titleMeta.titleParams } : {}),
    items: rows.map(([key, value]) => ({
      key,
      value: value ?? UNAVAILABLE,
      ...(LABEL_KEYS[key] ? { labelKey: LABEL_KEYS[key] } : {}),
    })),
  };
}

function text(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function gib(value) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d+$/.test(value))) return null;
  const bytes = Number(value);
  return Number.isFinite(bytes) && bytes >= 0 ? `${(bytes / 1024 ** 3).toFixed(1)} GiB` : null;
}

function bytesOf(value) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d+$/.test(value))) return null;
  const bytes = Number(value);
  return Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : null;
}

function enumValue(value, choices) {
  if (!Number.isInteger(value)) return null;
  return choices[value] ?? `未知（${value}）`;
}

function overviewSections(inventory, nvidia) {
  const cpus = os.cpus();
  const total = os.totalmem();
  const free = os.freemem();
  const sections = [
    section('cpu', '处理器', [
      ['型号', text(cpus[0]?.model)],
      ['逻辑处理器', cpus.length || null],
    ]),
    section('memory', '内存', [
      ['总容量', total > 0 ? gib(total) : null],
      ['当前可用', total > 0 && free <= total ? gib(free) : null],
    ]),
  ];
  const graphics = (inventory.graphics ?? []).filter((gpu) => text(gpu.Name) || gib(gpu.MemoryBytes));
  const normalize = (name) => name?.toLowerCase().replace(/\s+/g, ' ').trim();
  const unmatched = [...nvidia];
  const adapters = graphics.map((gpu) => {
    const match = unmatched.findIndex(({ name }) => normalize(name) === normalize(text(gpu.Name)));
    const [extra] = match >= 0 ? unmatched.splice(match, 1) : [];
    return { name: text(gpu.Name), memory: gib(gpu.MemoryBytes), temperature: extra?.temperature };
  });
  adapters.push(...unmatched.map(({ name, temperature }) => ({ name, temperature })));
  const rows = adapters.flatMap(({ name, memory, temperature }) => [
    ['型号', name], ['专用显存', memory], ['温度', temperature],
  ]);
  sections.push(section('graphics', '显卡与显存', rows.length ? rows : [
    ['型号', null], ['专用显存', null], ['温度', null],
  ]));
  return sections;
}

function smartGuidanceText(snapshot) {
  return snapshot.detected
    ? '已找到 CrystalDiskInfo 目录，但没有读到可用的快照文件。可在 CrystalDiskInfo 中保存快照后重新检测。'
    : '未找到本机的 CrystalDiskInfo。安装并保存快照后可自动读取；也可以在设置中选择快照目录。';
}

function storageSections(inventory, snapshot, options = {}) {
  const collapsedSmart = options.collapsedSmart === true;
  const physical = inventory.physicalDisks;
  const volumes = inventory.logicalDisks;
  const sections = [
    section('physical', '物理硬盘', [['数量', physical?.length ?? null]]),
    ...(physical ?? []).map((disk, index) => section(`physical-${index}`, `硬盘 ${index + 1}`, [
      ['型号', text(disk.FriendlyName)],
      ['介质类型', enumValue(disk.MediaType, MEDIA_TYPES)],
      ['连接方式', enumValue(disk.BusType, BUS_TYPES)],
      ['健康状态', enumValue(disk.HealthStatus, HEALTH_STATES)],
      ['运行状态', Array.isArray(disk.OperationalStatus)
        ? disk.OperationalStatus.map((value) => enumValue(value, OPERATIONAL_STATES)).filter(Boolean).join('、') || null
        : enumValue(disk.OperationalStatus, OPERATIONAL_STATES)],
      ['容量', gib(disk.Size)],
    ], { titleKey: 'main.pluginHardwareDiskNumber', titleParams: { number: index + 1 } })),
    section('volumes', '磁盘卷', [['数量', volumes?.length ?? null]]),
    ...(volumes ?? []).map((volume, index) => section(`volume-${index}`, text(volume.DeviceID) ?? `磁盘卷 ${index + 1}`, [
      ['卷名', text(volume.VolumeName)],
      ['容量', gib(volume.Size)],
      ['可用空间', gib(volume.FreeSpace)],
    ], text(volume.DeviceID)
      ? {}
      : { titleKey: 'main.pluginHardwareVolumeNumber', titleParams: { number: index + 1 } })),
    // 界面摘要只保留一行来源 + 一行指引，避免未配置时重复 7 行「未公开此项」。
    section('smart', '硬盘健康快照', [
      ['来源', snapshot.message],
      ...(collapsedSmart
        ? [['状态', smartGuidanceText(snapshot)]]
        : (!snapshot.entries.length ? Object.values(SMART_FIELDS).map((key) => [key, SMART_UNAVAILABLE]) : [])),
    ]),
    ...(!collapsedSmart && !snapshot.entries.length ? [section('smart-guidance', '硬盘健康快照指引', [
      ['状态', smartGuidanceText(snapshot)],
    ])] : []),
  ];
  for (const [index, entry] of snapshot.entries.entries()) {
    sections.push(section(`smart-${index}`, `硬盘快照 ${index + 1}`, [
      ['来源', `来自 CrystalDiskInfo 快照 · ${entry.date ?? '日期未公开'}`],
      ['型号', entry.model],
      ...Object.entries(SMART_FIELDS).map(([field, key]) => [key, entry[field] ?? UNAVAILABLE]),
    ], { titleKey: 'main.pluginHardwareSnapshotNumber', titleParams: { number: index + 1 } }));
  }
  return sections;
}

function storageMeta(inventory) {
  const volumes = (inventory.logicalDisks ?? []).flatMap((volume) => {
    const deviceId = text(volume.DeviceID);
    if (!deviceId) return [];
    return [{
      deviceId,
      volumeName: text(volume.VolumeName),
      totalBytes: bytesOf(volume.Size),
      freeBytes: bytesOf(volume.FreeSpace),
    }];
  });
  return {
    volumes,
    physicalDiskCount: inventory.physicalDisks?.length ?? null,
  };
}

function cdiMeta(snapshot) {
  return {
    detected: snapshot.detected === true,
    source: snapshot.source ?? null,
    path: snapshot.path ?? null,
    message: snapshot.message,
    entryCount: snapshot.entries.length,
  };
}

function isLocalAbsolute(directory) {
  return path.isAbsolute(directory) && (process.platform !== 'win32' || /^[a-z]:[\\/]/i.test(directory));
}

function pathsEqual(left, right) {
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

async function readSnapshot(file, signal) {
  const expected = await lstat(file, { bigint: true });
  if (!expected.isFile() || expected.nlink !== 1n || expected.size > BigInt(MAX_BUFFER)) return null;
  if (!pathsEqual(await realpath(file), file)) return null;
  const handle = await open(file, 'r');
  try {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || stat.dev !== expected.dev || stat.ino !== expected.ino) return null;
    if (!pathsEqual(await realpath(file), file)) return null;
    const bytes = Buffer.alloc(MAX_BUFFER + 1);
    let length = 0;
    while (length < bytes.length) {
      signal.throwIfAborted();
      const { bytesRead } = await handle.read(bytes, length, bytes.length - length, null);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > MAX_BUFFER) return null;
    const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le'
      : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
    return parseSnapshot(new TextDecoder(encoding).decode(bytes.subarray(0, length)));
  } finally {
    await handle.close();
  }
}

function parseSnapshot(content) {
  const entry = Object.create(null);
  let group = '';
  for (const line of content.split(/\r?\n/)) {
    const heading = /^\s*\[([^\]]+)\]\s*$/.exec(line);
    if (heading) {
      group = heading[1].trim().toLowerCase();
      continue;
    }
    const equals = line.indexOf('=');
    if (equals < 1) continue;
    const key = line.slice(0, equals).trim().toLowerCase();
    const value = line.slice(equals + 1).trim().replace(/^"([^"]*)"$/u, '$1').trim();
    if (!value || value.length > 128) continue;
    const field = key === 'date' || key === 'model' || Object.hasOwn(SMART_FIELDS, key) ? key
      : group === 'date' || Object.hasOwn(SMART_FIELDS, group) ? group : null;
    if (!field) continue;
    const unit = Object.hasOwn(SMART_UNITS, field) ? SMART_UNITS[field] : '';
    entry[field] = field === 'healthstatus' && /^\d+$/u.test(value) ? CDI_HEALTH_STATES[value] ?? CDI_HEALTH_STATES[0]
      : unit && /^-?\d+(?:\.\d+)?$/u.test(value) ? `${value}${unit}` : value;
  }
  return Object.keys(SMART_FIELDS).some((key) => entry[key] !== undefined) ? entry : null;
}

function normalizeCdiLocation(value) {
  let raw = text(value);
  if (!raw) return null;
  raw = raw.replace(/^"(.*)"(?:,\s*-?\d+)?$/u, '$1').trim();
  if (!raw || raw.includes('\0')) return null;
  if (/\.(?:exe|lnk)$/iu.test(raw)) raw = path.dirname(raw);
  return raw;
}

function cdiCandidateDirs(inventory) {
  const candidates = new Map();
  const add = (value, requireExecutable = false) => {
    const dir = normalizeCdiLocation(value);
    if (!dir || !isLocalAbsolute(dir)) return;
    const key = process.platform === 'win32' ? dir.toLowerCase() : dir;
    if (!candidates.has(key)) candidates.set(key, { dir, requireExecutable });
  };
  for (const install of inventory?.cdiInstalls ?? []) {
    if (!install || typeof install !== 'object') continue;
    add(install.InstallLocation);
    add(install.DisplayIcon);
  }
  const bases = [
    process.env.ProgramFiles,
    process.env['ProgramFiles(x86)'],
    process.env.LOCALAPPDATA,
    process.env.USERPROFILE,
  ].filter((value) => typeof value === 'string' && isLocalAbsolute(value));
  for (const base of bases) {
    add(path.join(base, 'CrystalDiskInfo'));
    add(path.join(base, 'Programs', 'CrystalDiskInfo'));
    add(path.join(base, 'scoop', 'apps', 'crystaldiskinfo', 'current'));
  }
  for (const volume of inventory?.logicalDisks ?? []) {
    const drive = text(volume?.DeviceID);
    if (!drive || !/^[a-z]:$/iu.test(drive)) continue;
    for (const folder of ['Tools', 'Portable', 'Software', 'Soft', '', 'Program Files']) {
      add(path.join(`${drive}\\`, folder, 'CrystalDiskInfo'));
    }
  }
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) add(dir, true);
  return candidates.values();
}

async function resolveCdiDir(candidate, signal) {
  signal.throwIfAborted();
  try {
    const real = await realpath(candidate);
    signal.throwIfAborted();
    if (!isLocalAbsolute(real)) return null;
    const stat = await lstat(real);
    if (!stat.isDirectory()) return null;
    if (path.basename(real).toLowerCase() === 'smart') return path.dirname(real);
    return real;
  } catch {
    return null;
  }
}

async function hasCrystalDiskInfoExecutable(directory, signal) {
  for (const name of ['DiskInfo64.exe', 'DiskInfo32.exe', 'DiskInfoA64.exe', 'DiskInfo.exe']) {
    signal.throwIfAborted();
    const stat = await lstat(path.join(directory, name)).catch(() => null);
    if (stat?.isFile()) return true;
  }
  return false;
}

/**
 * 自动探测本机 CrystalDiskInfo：优先注册表安装位置，其次 Program Files、
 * Scoop 与常见便携目录；只认带 Smart 快照子目录或 DiskInfo 可执行文件的目录。
 */
async function detectCrystalDiskInfo(inventory, signal) {
  if (process.platform !== 'win32') return null;
  let executableDirectory = null;
  for (const { dir, requireExecutable } of cdiCandidateDirs(inventory)) {
    const resolved = await resolveCdiDir(dir, signal);
    if (!resolved) continue;
    const foundExecutable = requireExecutable ? await hasCrystalDiskInfoExecutable(resolved, signal) : false;
    if (requireExecutable && !foundExecutable) continue;
    try {
      const smartStat = await lstat(path.join(resolved, 'Smart'));
      signal.throwIfAborted();
      if (smartStat.isDirectory()) return resolved;
    } catch {
      signal.throwIfAborted();
    }
    if (!executableDirectory && (foundExecutable || await hasCrystalDiskInfoExecutable(resolved, signal))) {
      executableDirectory = resolved;
    }
  }
  return executableDirectory;
}

async function readSnapshots(dataDir, signal, inventory) {
  const entries = [];
  let message = '尚未配置硬盘健康快照目录。';
  let source = null;
  let root = null;
  if (dataDir) {
    try {
      const config = JSON.parse(await readFile(path.join(dataDir, 'config.json'), { encoding: 'utf8', signal }));
      signal.throwIfAborted();
      const directory = text(config?.values?.crystalDiskInfoDir);
      if (directory) {
        const real = isLocalAbsolute(directory) ? await realpath(directory).catch(() => null) : null;
        if (!real || !isLocalAbsolute(real)) {
          message = '请选择本机的硬盘健康快照目录。';
        } else {
          message = '所选目录中没有可读取的硬盘健康快照。';
          try {
            if ((await lstat(path.join(real, 'Smart'))).isDirectory()) {
              root = real;
              source = 'config';
            }
          } catch {
            signal.throwIfAborted();
          }
        }
      }
    } catch (error) {
      signal.throwIfAborted();
      if (error.code !== 'ENOENT') message = '硬盘健康快照暂时无法读取。';
    }
  }
  if (!root) {
    const auto = await detectCrystalDiskInfo(inventory, signal);
    if (auto) {
      root = auto;
      source = 'auto';
      message = '已自动找到本机的 CrystalDiskInfo 快照目录。';
    }
  }
  if (root) {
    signal.throwIfAborted();
    const smartDir = path.join(root, 'Smart');
    try {
      if (!(await lstat(smartDir)).isDirectory()) {
        message = source === 'auto'
          ? '已自动找到 CrystalDiskInfo 目录，但其中没有可读取的硬盘健康快照。'
          : '所选目录中没有可读取的硬盘健康快照。';
        return { entries, message, source, path: root, detected: true };
      }
      let count = 0;
      for await (const child of await opendir(smartDir)) {
        signal.throwIfAborted();
        if (count++ >= MAX_SNAPSHOTS) break;
        if (!child.isDirectory()) continue;
        try {
          const entry = await readSnapshot(path.join(smartDir, child.name, 'Smart.ini'), signal);
          if (entry) entries.push({ ...entry, model: entry.model ?? child.name });
        } catch {
          signal.throwIfAborted();
        }
      }
      message = source === 'auto'
        ? (entries.length
            ? '已读取自动找到的 CrystalDiskInfo 硬盘健康快照。'
            : '已自动找到 CrystalDiskInfo 目录，但其中没有可读取的硬盘健康快照。')
        : (entries.length
            ? '已读取用户配置目录中的硬盘健康快照。'
            : '所选目录中没有可读取的硬盘健康快照。');
      if (count > MAX_SNAPSHOTS) message += ` 已检查至多 ${MAX_SNAPSHOTS} 个目录条目。`;
    } catch (error) {
      signal.throwIfAborted();
      if (error.code !== 'ENOENT') message = '硬盘健康快照暂时无法读取。';
    }
  }
  return { entries, message, source, path: root, detected: Boolean(root) };
}

async function inspectSections(options, { overview, storage }) {
  const completion = new AbortController();
  const caller = options?.signal;
  const signals = [lifetime.signal, completion.signal];
  if (caller) signals.push(caller);
  const signal = AbortSignal.any(signals);
  signal.throwIfAborted();

  let onAbort;
  const aborted = new Promise((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  // 文件系统元数据查询没有单独的取消接口，整体截止时间仍要让刷新及时返回。
  // 给 readInventory 主查询（6 秒）、回退采集（2 秒）和 taskkill.exe 回收进程树留出高负载余量，仍低于 Vitest 的 30 秒超时。
  const timer = setTimeout(() => completion.abort(new Error('硬件体检读取超时，请重试。')), 15_000);
  try {
    const isWindows = process.platform === 'win32';
    // 先拿硬件清单（也顺带提供注册表里的 CDI 安装线索），再并行读取显卡与快照。
    const inventoryOutcome = await Promise.race([aborted, isWindows
      ? readInventory(signal).then(
          (value) => ({ ok: true, value }),
          (reason) => ({ ok: false, reason }),
        )
      : Promise.resolve({ ok: true, value: {} })]);
    signal.throwIfAborted();
    const inventory = inventoryOutcome.ok ? inventoryOutcome.value : {};
    const [nvidiaResult, snapshotsResult] = await Promise.race([aborted, Promise.allSettled([
      isWindows && overview ? readNvidia(signal) : Promise.resolve([]),
      storage ? readSnapshots(context?.dataDir, signal, inventory) : Promise.resolve(null),
    ])]);
    signal.throwIfAborted();
    const nvidia = nvidiaResult.status === 'fulfilled' ? nvidiaResult.value : [];
    const snapshots = snapshotsResult.status === 'fulfilled' && snapshotsResult.value
      ? snapshotsResult.value
      : { entries: [], message: '硬盘健康快照暂时无法读取。', source: null, path: null, detected: false };
    // 存储模式且没有任何可用来源时保持原有「整次失败」语义；有快照则仍返回部分结果。
    if (!inventoryOutcome.ok && storage && snapshots.entries.length === 0) {
      throw inventoryOutcome.reason;
    }
    return {
      sections: [
        ...(overview ? overviewSections(inventory, nvidia) : []),
        ...(storage ? storageSections(inventory, snapshots, { collapsedSmart: overview }) : []),
      ],
      ...(storage ? { storage: storageMeta(inventory), cdi: cdiMeta(snapshots) } : {}),
      ...(!inventoryOutcome.ok ? { inventoryUnavailable: true } : {}),
    };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onAbort);
    completion.abort();
  }
}

export function inspect(args, options) {
  if (args?.temperatureOnly === true) {
    if (process.platform !== 'win32') return [];
    const signal = options?.signal
      ? AbortSignal.any([options.signal, lifetime.signal])
      : lifetime.signal;
    return readNvidia(signal);
  }
  return inspectSections(options, { overview: true, storage: true });
}

export function inspectHardwareOverview(_args, options) {
  return inspectSections(options, { overview: true, storage: false });
}

export function inspectStorageHealth(_args, options) {
  return inspectSections(options, { overview: false, storage: true });
}
