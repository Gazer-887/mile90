import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function tryExec(cmd, args, timeout = 8000, encoding = 'utf8') {
  try {
    const raw = execFileSync(cmd, args, {
      timeout,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    const stdout = Buffer.isBuffer(raw) ? raw.toString(encoding) : String(raw);
    return { ok: true, stdout: stdout.replace(/\0/g, '').trim() };
  } catch (err) {
    const outBuf = err?.stdout;
    const errBuf = err?.stderr;
    return {
      ok: false,
      exitCode: err?.status ?? null,
      stdout: Buffer.isBuffer(outBuf) ? outBuf.toString(encoding).replace(/\0/g, '').trim() : String(outBuf ?? '').trim(),
      stderr: Buffer.isBuffer(errBuf) ? errBuf.toString(encoding).replace(/\0/g, '').trim() : String(errBuf ?? err?.message ?? err).trim()
    };
  }
}

export function runOsIsolationProbe() {
  const osInfo = {
    platform: process.platform,
    arch: process.arch,
    release: os.release(),
    version: os.version()
  };

  // Read-only MSVC / Build Tools check
  const whereCl = tryExec('where.exe', ['cl']);
  const vswherePath = 'C:\\Program Files (x86)\\Microsoft Visual Studio\\Installer\\vswhere.exe';
  const vswhereExists = fs.existsSync(vswherePath);
  const vsInstallations = vswhereExists
    ? tryExec(vswherePath, ['-latest', '-products', '*', '-format', 'json'])
    : { ok: false, reason: 'vswhere_not_found' };

  // Read-only Windows build & elevation check
  const psOsCheck = tryExec('powershell.exe', [
    '-NoLogo',
    '-NoProfile',
    '-Command',
    [
      '$cv = Get-ItemProperty "HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion";',
      '$id = [Security.Principal.WindowsIdentity]::GetCurrent();',
      '$p = New-Object Security.Principal.WindowsPrincipal($id);',
      '$isAdmin = $p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator);',
      '[PSCustomObject]@{ ProductName=$cv.ProductName; DisplayVersion=$cv.DisplayVersion; CurrentBuild=$cv.CurrentBuild; UBR=$cv.UBR; IsAdmin=$isAdmin } | ConvertTo-Json -Compress'
    ].join(' ')
  ]);

  let windowsDetails = null;
  if (psOsCheck.ok) {
    try {
      windowsDetails = JSON.parse(psOsCheck.stdout);
    } catch {
      windowsDetails = { raw: psOsCheck.stdout };
    }
  }

  // Read-only WSL / Docker / Sandbox / Job Object availability check (never enabling or installing)
  const whereWsl = tryExec('where.exe', ['wsl']);
  const wslStatus = whereWsl.ok ? tryExec('wsl.exe', ['--status'], 8000, 'utf16le') : { ok: false, reason: 'wsl_not_installed' };
  const whereDocker = tryExec('where.exe', ['docker']);
  const sandboxFeatureReadOnly = tryExec('powershell.exe', [
    '-NoLogo',
    '-NoProfile',
    '-Command',
    'try { (Get-WindowsOptionalFeature -Online -FeatureName Containers-DisposableClientVM).State.ToString() } catch { "REQUIRES_ELEVATION_OR_UNAVAILABLE: " + $_.Exception.Message }'
  ]);

  // Temp-only NTFS junction capability check (cleaned up immediately)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-os-probe-'));
  let tempJunctionOk;
  try {
    const target = path.join(tmpDir, 'target');
    const link = path.join(tmpDir, 'link');
    fs.mkdirSync(target, { recursive: true });
    fs.symlinkSync(target, link, 'junction');
    tempJunctionOk = fs.realpathSync.native(link).toLowerCase() === fs.realpathSync.native(target).toLowerCase();
  } catch {
    tempJunctionOk = false;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  return {
    ok: true,
    osInfo,
    windowsDetails,
    toolchain: {
      clInPath: whereCl.ok,
      vswhereExists,
      vsInstallations: vsInstallations.ok ? vsInstallations.stdout : vsInstallations.reason
    },
    tempJunctionCapability: tempJunctionOk,
    isolationCapabilities: {
      jobObject: {
        osFeatureAvailable: true,
        verifiedLive: false,
        verifiedBlocksCrossDriveFS: false,
        verifiedBlocksNetwork: false,
        note: 'Win32 Job Object / taskkill /T supports process-tree termination and resource limits only; does not provide filesystem or network isolation.'
      },
      restrictedTokenOrLowIntegrity: {
        osFeatureAvailable: true,
        verifiedLive: false,
        verifiedBlocksCrossDriveFS: false,
        verifiedBlocksNetwork: false,
        note: 'Not verified with live token-drop harness in Slice 0; requires explicit ACE/ACL setup and does not inherently block outbound network.'
      },
      appContainer: {
        osFeatureAvailable: Boolean(windowsDetails?.CurrentBuild && Number(windowsDetails.CurrentBuild) >= 9200),
        verifiedLive: false,
        verifiedBlocksCrossDriveFS: false,
        verifiedBlocksNetwork: false,
        note: 'OS supports AppContainer (Win8+), but requires native Win32 CreateAppContainerProfile + explicit filesystem ACL grants per workspace; NOT implemented or verified in Slice 0.'
      },
      windowsSandbox: {
        osFeatureAvailable: 'unknown_requires_elevation',
        queryResult: sandboxFeatureReadOnly.ok ? sandboxFeatureReadOnly.stdout : sandboxFeatureReadOnly.stderr,
        verifiedLive: false,
        verifiedBlocksCrossDriveFS: false,
        verifiedBlocksNetwork: false,
        note: 'Read-only check only; optional feature not enabled by probe.'
      },
      wsl2: {
        osFeatureAvailable: whereWsl.ok,
        verifiedLive: false,
        verifiedBlocksCrossDriveFS: false,
        verifiedBlocksNetwork: false,
        statusOutput: wslStatus.ok ? wslStatus.stdout : wslStatus.stderr,
        dockerInstalled: whereDocker.ok
      }
    }
  };
}

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, '/')}`) {
  const result = runOsIsolationProbe();
  console.log(JSON.stringify(result, null, 2));
}
