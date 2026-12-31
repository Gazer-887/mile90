import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'vitest';
import { isSmartReadonlyCommand } from '../../src/core/security/command-whitelist.js';

function makeWorkspace(): { root: string; cleanup: () => void } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-cmdwl-'));
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'notes.txt'), 'hello\n', 'utf8');
  fs.writeFileSync(path.join(root, 'src', 'a.ts'), 'export const a = 1;\n', 'utf8');
  return {
    root,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

test('smart 只读命令白名单：放行项目内的只读调用', () => {
  const ws = makeWorkspace();
  try {
    const context = { workspaceRoot: ws.root };
    for (const command of [
      'pwd',
      'whoami',
      'ls -la .',
      'ls src',
      'dir /b',
      'cat notes.txt',
      'type notes.txt',
      'head -n 5 notes.txt',
      'tail -n 5 src/a.ts',
      'wc -l notes.txt',
      'cygpath -w .',
      'where git',
      'git status',
      'git status --porcelain',
      'git log --oneline -5',
      'git diff HEAD~1',
      'git rev-parse --show-toplevel',
      'git --version',
    ]) {
      assert.equal(isSmartReadonlyCommand(command, context), true, `应放行：${command}`);
    }
  } finally {
    ws.cleanup();
  }
});

test('smart 只读命令白名单：拒绝写操作、解释器与 shell 解释面', () => {
  const ws = makeWorkspace();
  try {
    const context = { workspaceRoot: ws.root };
    for (const command of [
      'rm -rf src',
      'git push',
      'git commit -m x',
      'node -e "1"',
      'npm install',
      'ls; rm -rf src',
      'ls && rm -rf src',
      'cat notes.txt | sh',
      'echo hi > notes.txt',
      'cat $(whoami)',
      'curl https://example.com',
      'ls -la /',
      'cat C:/Windows/win.ini',
      'cat ../outside.txt',
      'cat ~/.ssh/id_rsa',
      'cat %APPDATA%/secrets',
      'pwd extra',
    ]) {
      assert.equal(isSmartReadonlyCommand(command, context), false, `应拒绝：${command}`);
    }
  } finally {
    ws.cleanup();
  }
});