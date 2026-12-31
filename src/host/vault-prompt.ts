import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { VaultFailure } from '../shared/vault.js';

export interface VaultPromptTheme {
  mode: 'light' | 'dark';
  canvas: string;
  surface: string;
  inputBg: string;
  fg: string;
  fgMuted: string;
  border: string;
  accent: string;
  accentFg: string;
  danger: string;
}

const hex = z.string().regex(/^#[0-9a-fA-F]{6}$/);
export const vaultPromptThemeSchema = z.object({
  mode: z.enum(['light', 'dark']), canvas: hex, surface: hex, inputBg: hex, fg: hex,
  fgMuted: hex, border: hex, accent: hex, accentFg: hex, danger: hex,
}).strict();

function luminance(color: string) {
  const channel = (i: number) => {
    const v = parseInt(color.slice(i, i + 2), 16) / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

function readable(a: string, b: string) {
  const x = luminance(a), y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05) >= 4.5;
}

export function resolveVaultPromptTheme(
  mode: 'light' | 'dark', accentHex?: string | null,
  overrides?: { surface?: string | null; fg?: string | null },
): VaultPromptTheme {
  const dark = mode === 'dark';
  const theme = dark ? {
    mode, canvas: '#111013', surface: '#19171c', inputBg: '#201d24', fg: '#f2eeee',
    fgMuted: '#938b91', border: '#817683', accent: '#b09ba9', accentFg: '#141216', danger: '#df807d',
  } : {
    mode, canvas: '#f3efed', surface: '#fcfbfa', inputBg: '#f6f1ef', fg: '#1f1c1e',
    fgMuted: '#6b6167', border: '#82757e', accent: '#3f5359', accentFg: '#f8f5f3', danger: '#8e3b38',
  };
  const fg = hex.safeParse(overrides?.fg).data;
  const surface = hex.safeParse(overrides?.surface).data;
  if (fg && readable(fg, theme.canvas) && readable(fg, theme.inputBg) && readable(fg, theme.surface)) theme.fg = fg;
  if (surface && readable(surface, theme.fg)) theme.surface = surface;
  const accent = hex.safeParse(accentHex).data;
  if (accent) {
    // 沿原色向白或黑逐步混合，保留色相和可读的按钮文字。
    for (let step = 0; step <= 20; step++) {
      const candidate = step === 0 ? accent : accent.replace(/[a-f\d]{2}/gi, pair =>
        Math.round((parseInt(pair, 16) * (20 - step) + (dark ? 255 : 0) * step) / 20).toString(16).padStart(2, '0'));
      if (readable(candidate, theme.accentFg)) {
        theme.accent = candidate;
        break;
      }
    }
  }
  return theme;
}

export function resolveVaultPromptThemeFromSettings(
  mode: 'light' | 'dark',
  settings: {
    accentColor?: string | null;
    customTheme?: {
      enabled?: boolean;
      accentColor?: string | null;
      surfaceColor?: string | null;
      foregroundColor?: string | null;
      lightSurfaceColor?: string | null;
      darkSurfaceColor?: string | null;
      lightForegroundColor?: string | null;
      darkForegroundColor?: string | null;
    } | null;
  },
): VaultPromptTheme {
  const ct = settings.customTheme;
  if (!ct?.enabled) return resolveVaultPromptTheme(mode, settings.accentColor);
  const dark = mode === 'dark';
  return resolveVaultPromptTheme(mode, settings.accentColor ?? ct.accentColor, {
    surface: (dark ? ct.darkSurfaceColor : ct.lightSurfaceColor) ?? ct.surfaceColor ?? null,
    fg: (dark ? ct.darkForegroundColor : ct.lightForegroundColor) ?? ct.foregroundColor ?? null,
  });
}

export interface VaultPromptOptions {
  theme?: VaultPromptTheme;
  locale?: string;
  ownerHwnd?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}
interface PromptInput extends VaultPromptOptions {
  mode: 'add' | 'replace' | 'temporary';
  origin?: string;
  alias?: string;
  maskedAccount?: string;
}
const submission = z.object({
  status: z.literal('submitted'), origin: z.string().min(1).max(2048), alias: z.string().max(80).optional(),
  username: z.string().min(1).max(4096), password: z.string().min(1).max(16384), remember: z.boolean().optional(),
}).strict();
export type VaultSubmission = z.infer<typeof submission>;
export interface VaultPromptDriver {
  prompt(input: PromptInput): Promise<VaultSubmission | VaultFailure>;
  available?(): boolean;
}

export function resolveDefaultVaultPromptPath(appRoot = process.cwd()) {
  const relative = path.join('vault-prompt', 'jsll-vault-prompt.exe');
  if (process.resourcesPath) {
    const packaged = path.join(process.resourcesPath, relative);
    if (fs.existsSync(packaged)) return packaged;
  }
  return path.join(appRoot, 'build', relative);
}

let running = false;
export class NativeVaultPromptDriver implements VaultPromptDriver {
  constructor(private readonly executable = resolveDefaultVaultPromptPath()) {}

  available() {
    return process.platform === 'win32' && !!fs.statSync(this.executable, { throwIfNoEntry: false })?.isFile();
  }

  async prompt({ signal, ...input }: PromptInput): Promise<VaultSubmission | VaultFailure> {
    if (running) return { status: 'busy' };
    if (signal?.aborted) return { status: 'cancelled' };
    running = true;
    try {
      if (!this.available()) return { status: 'failed' };
      if ((input.origin?.length ?? 0) > 2048 || (input.alias?.length ?? 0) > 80 ||
          (input.maskedAccount?.length ?? 0) > 4096) return { status: 'failed' };
      const requested = input.timeoutMs ?? 120000;
      const timeoutMs = Number.isFinite(requested) ? Math.max(1000, Math.min(120000, Math.floor(requested))) : 120000;
      const theme = vaultPromptThemeSchema.safeParse(input.theme);
      const line = JSON.stringify({ ...input, theme: theme.success ? theme.data : undefined, timeoutMs }) + '\n';
      if (line.length > 32769) return { status: 'failed' };
      return await new Promise<VaultSubmission | VaultFailure>((resolve) => {
        const child = spawn(this.executable, [], { windowsHide: true, stdio: ['pipe','pipe','ignore'] });
        const buffer = Buffer.alloc(160 * 1024);
        let length = 0;
        let stopped: VaultFailure | undefined;
        const stop = (status: VaultFailure['status']) => {
          stopped ??= { status };
          buffer.fill(0);
          if (child.exitCode === null && !child.killed) child.kill();
        };
        const abort = () => stop('cancelled');
        const timer = setTimeout(() => stop('timeout'), timeoutMs + 1000);
        signal?.addEventListener('abort', abort, { once: true });
        child.on('error', () => stop('failed'));
        child.stdin.on('error', () => stop('failed'));
        child.stdout.on('error', () => stop('failed'));
        child.stdout.on('data', (chunk: Buffer) => {
          if (!stopped) {
            if (length + chunk.length > buffer.length) stop('failed');
            else length += chunk.copy(buffer, length);
          }
          chunk.fill(0);
        });
        child.once('close', (code) => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', abort);
          try {
            if (stopped || code !== 0) return resolve(stopped ?? { status: 'failed' });
            const raw = JSON.parse(buffer.toString('utf8', 0, length));
            if (raw.status === 'cancelled' || raw.status === 'timeout') resolve({ status: raw.status });
            else resolve(submission.parse(raw));
          } catch {
            resolve({ status: 'failed' });
          } finally {
            buffer.fill(0);
          }
        });
        try {
          child.stdin.end(line);
        } catch {
          stop('failed');
        }
      });
    } catch {
      return { status: 'failed' };
    } finally {
      running = false;
    }
  }
}
