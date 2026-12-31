import { t } from '../shared/i18n/index.js';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { DesktopShellDetail, DesktopShellId } from '../shared/desktop.js';


export interface DetectedShell {
  id: DesktopShellId;
  label: string;
  executablePath: string;
  args: string[];
  isDefault: boolean;
  source: string;
}

export interface ShellProbeDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  existsSync?: (p: string) => boolean;
  execFileSync?: (cmd: string, args: string[]) => string;
}

function defaultExec(cmd: string, args: string[]): string {
  return execFileSync(cmd, args, {
    encoding: 'utf8',
    timeout: 5000,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
}

function detectPowerShell(deps: Required<ShellProbeDeps>): DetectedShell | null {
  if (deps.platform !== 'win32') {
    const candidates = ['/usr/bin/pwsh', '/usr/local/bin/pwsh', 'pwsh'];
    for (const c of candidates) {
      if (c.startsWith('/') && deps.existsSync(c)) {
        return {
          id: 'powershell',
          label: 'PowerShell',
          executablePath: c,
          args: ['-NoLogo'],
          isDefault: true,
          source: 'system',
        };
      }
    }
    return null;
  }

  const systemRoot = deps.env.SystemRoot || deps.env.WINDIR || 'C:\\Windows';
  const winPs = path.join(
    systemRoot,
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  if (deps.existsSync(winPs)) {
    return {
      id: 'powershell',
      label: 'PowerShell',
      executablePath: winPs,
      args: ['-NoLogo'],
      isDefault: true,
      source: 'system-root',
    };
  }

  try {
    const out = deps.execFileSync('where.exe', ['powershell.exe']);
    for (const line of out.split(/\r?\n/)) {
      const p = line.trim();
      if (p && deps.existsSync(p)) {
        return {
          id: 'powershell',
          label: 'PowerShell',
          executablePath: p,
          args: ['-NoLogo'],
          isDefault: true,
          source: 'PATH',
        };
      }
    }
  } catch {
    // ignore
  }

  return null;
}

function detectGitBash(deps: Required<ShellProbeDeps>): DetectedShell | null {
  if (deps.platform !== 'win32') {
    return null;
  }

  const candidates: Array<{ exe: string; source: string }> = [];

  try {
    const whereOut = deps.execFileSync('where.exe', ['bash']);
    for (const line of whereOut.split(/\r?\n/)) {
      const p = line.trim();
      if (
        p &&
        !p.toLowerCase().includes('\\system32\\bash.exe') &&
        deps.existsSync(p)
      ) {
        candidates.push({ exe: p, source: 'PATH' });
      }
    }
  } catch {
    // not in PATH
  }

  const regKeys = [
    'HKLM\\SOFTWARE\\GitForWindows',
    'HKCU\\SOFTWARE\\GitForWindows',
    'HKLM\\SOFTWARE\\WOW6432Node\\GitForWindows',
  ];
  for (const key of regKeys) {
    try {
      const regOut = deps.execFileSync('reg.exe', [
        'query',
        key,
        '/v',
        'InstallPath',
      ]);
      const match = regOut.match(/InstallPath\s+REG_SZ\s+(.+)/i);
      if (match?.[1]) {
        const bashExe = path.join(match[1].trim(), 'bin', 'bash.exe');
        if (deps.existsSync(bashExe)) {
          candidates.push({ exe: bashExe, source: `registry:${key}` });
        }
      }
    } catch {
      // registry key absent
    }
  }

  for (const envName of ['ProgramFiles', 'ProgramFiles(x86)', 'LocalAppData']) {
    const base = deps.env[envName];
    if (!base) {
      continue;
    }
    const candidate = path.join(base, 'Git', 'bin', 'bash.exe');
    if (deps.existsSync(candidate)) {
      candidates.push({ exe: candidate, source: `env:${envName}` });
    }
  }

  const seen = new Set<string>();
  for (const item of candidates) {
    const key = item.exe.toLowerCase();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    return {
      id: 'git-bash',
      label: 'Git Bash',
      executablePath: item.exe,
      args: ['--login', '-i'],
      isDefault: false,
      source: item.source,
    };
  }

  return null;
}

export function detectAvailableShells(
  probeDeps?: ShellProbeDeps,
): DetectedShell[] {
  const deps: Required<ShellProbeDeps> = {
    platform: probeDeps?.platform ?? process.platform,
    env: probeDeps?.env ?? process.env,
    existsSync: probeDeps?.existsSync ?? fs.existsSync,
    execFileSync: probeDeps?.execFileSync ?? defaultExec,
  };

  const result: DetectedShell[] = [];
  const ps = detectPowerShell(deps);
  if (ps) {
    result.push(ps);
  }
  const gitBash = detectGitBash(deps);
  if (gitBash) {
    result.push(gitBash);
  }
  return result;
}

export function toDesktopShellDetails(
  shells: readonly DetectedShell[],
): DesktopShellDetail[] {
  return shells.map((s) => ({
    id: s.id,
    label: s.label,
    isDefault: s.isDefault,
    available: true,
    isolated: false,
    privilegeNote: t('errors.hostStage.terminalBoundary'),
  }));
}
