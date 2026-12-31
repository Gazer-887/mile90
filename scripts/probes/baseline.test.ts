import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { createDeepSeek } from '@ai-sdk/deepseek';
import { streamText } from 'ai';
import { rgPath } from '@vscode/ripgrep';
import { z } from 'zod';
import {
  detectDangerousWindowsPath,
  isSameOrSubPathWindows,
  verifyPathInsideRoot
} from './path-guard-proto.js';

const PROBE_MARKER = '.jiushililu-test-data-dir';

let tempBaseDir: string;
let workspaceDir: string;
let outsideDir: string;
let isolatedDataDir: string;

beforeAll(() => {
  tempBaseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-vitest-'));
  workspaceDir = path.join(tempBaseDir, 'workspace');
  outsideDir = path.join(tempBaseDir, 'outside');
  isolatedDataDir = path.join(tempBaseDir, 'data');

  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.mkdirSync(isolatedDataDir, { recursive: true });
  fs.writeFileSync(path.join(isolatedDataDir, PROBE_MARKER), 'synthetic-test-only\n', 'utf8');
  fs.writeFileSync(path.join(workspaceDir, 'hello.txt'), 'hello jiushililu\n', 'utf8');
  fs.writeFileSync(path.join(workspaceDir, '.env'), 'SYNTHETIC_ENV_ENTRY=synthetic-probe-value-001\n', 'utf8');
  fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'outside secret\n', 'utf8');
});

afterAll(() => {
  if (tempBaseDir && fs.existsSync(tempBaseDir)) {
    fs.rmSync(tempBaseDir, { recursive: true, force: true });
  }
});

describe('Slice 0 baseline environment & contract probes', () => {
  it('runs on Node >= 22.12.0', () => {
    const [major = 0, minor = 0] = process.versions.node.split('.').map(Number);
    expect(major > 22 || (major === 22 && minor >= 12)).toBe(true);
  });

  it('supports node:sqlite create, insert, select and WAL in isolated temp DB', () => {
    const dbPath = path.join(isolatedDataDir, 'probe.sqlite');
    const db = new DatabaseSync(dbPath);
    try {
      db.exec('PRAGMA journal_mode = WAL;');
      db.exec('CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, title TEXT NOT NULL);');
      const insert = db.prepare('INSERT INTO sessions (id, title) VALUES (?, ?)');
      insert.run('s1', '测试会话');
      const row = db.prepare('SELECT id, title FROM sessions WHERE id = ?').get('s1') as
        | { id: string; title: string }
        | undefined;
      expect(row).toEqual({ id: 's1', title: '测试会话' });
    } finally {
      db.close();
    }
  });

  it('rejects opening un-marked or production-like data directory in test guard', () => {
    const unmarkedDir = path.join(tempBaseDir, 'unmarked-data');
    fs.mkdirSync(unmarkedDir, { recursive: true });
    const hasMarker = (dir: string) =>
      isSameOrSubPathWindows(dir, tempBaseDir) && fs.existsSync(path.join(dir, PROBE_MARKER));
    expect(hasMarker(isolatedDataDir)).toBe(true);
    expect(hasMarker(unmarkedDir)).toBe(false);
    expect(hasMarker('C:/mock-data/Mile90Data')).toBe(false);
  });

  it('PathGuard blocks traversal, ADS, device names, UNC, and Windows Junction escapes', () => {
    expect(verifyPathInsideRoot('hello.txt', workspaceDir).ok).toBe(true);
    expect(verifyPathInsideRoot('..\\outside\\secret.txt', workspaceDir).ok).toBe(false);
    expect(detectDangerousWindowsPath('hello.txt:ads')).toBe('ntfs_alternate_data_stream_or_colon');
    expect(detectDangerousWindowsPath('CON')).toBe('windows_reserved_device_name');
    expect(detectDangerousWindowsPath('NUL.txt')).toBe('windows_reserved_device_name');
    expect(detectDangerousWindowsPath('\\\\127.0.0.1\\c$\\Windows')).toBe('unc_network_path');
    expect(detectDangerousWindowsPath('\\\\?\\C:\\Windows')).toBe('windows_device_or_extended_namespace');
    expect(detectDangerousWindowsPath('file.txt.')).toBe('trailing_dot_segment');

    const junctionPath = path.join(workspaceDir, 'link-out');
    fs.symlinkSync(outsideDir, junctionPath, 'junction');
    const escaped = verifyPathInsideRoot(path.join(junctionPath, 'secret.txt'), workspaceDir);
    expect(escaped.ok).toBe(false);
    expect(escaped.reason).toBe('outside_root_after_realpath');
  });

  it('PathGuard catches TOCTOU junction swap after initial approval check', () => {
    const swapTarget = path.join(workspaceDir, 'toctou-dir');
    fs.mkdirSync(swapTarget, { recursive: true });
    const firstCheck = verifyPathInsideRoot('toctou-dir\\item.txt', workspaceDir);
    expect(firstCheck.ok).toBe(true);

    fs.rmSync(swapTarget, { recursive: true, force: true });
    fs.symlinkSync(outsideDir, swapTarget, 'junction');
    const secondCheck = verifyPathInsideRoot('toctou-dir\\item.txt', workspaceDir);
    expect(secondCheck.ok).toBe(false);
    expect(secondCheck.reason).toBe('outside_root_after_realpath');
  });

  it('exports ai, @ai-sdk/deepseek and zod without making any network call', () => {
    const deepseek = createDeepSeek({ apiKey: 'sk-synthetic-unit-test-only' });
    const model = deepseek('deepseek-chat');
    expect(model.modelId).toBe('deepseek-chat');
    expect(typeof streamText).toBe('function');
    expect(z.object({ ok: z.boolean() }).parse({ ok: true })).toEqual({ ok: true });
  });

  it('runs @vscode/ripgrep binary against synthetic workspace', () => {
    expect(fs.existsSync(rgPath)).toBe(true);
    const out = execFileSync(
      rgPath,
      ['--no-ignore', '--glob', '!.env*', 'hello', workspaceDir],
      { encoding: 'utf8' }
    );
    expect(out).toContain('hello jiushililu');
    expect(out).not.toContain('SYNTHETIC_ENV_ENTRY');
  });
});
