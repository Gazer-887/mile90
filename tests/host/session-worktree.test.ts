import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, test } from 'vitest';
import { disposeWin32HandleWorker } from '../../src/core/security/index.js';
import {
  SESSION_WORKTREE_ROOT_DIR_NAME,
  SessionWorktreeManager,
  resolveSessionWorktreeRoot,
  type GitRunner,
} from '../../src/host/team-workspace.js';
import { sessionWorktreeStateKey, type SessionWorktreeInfo } from '../../src/shared/contracts/session-runtime.js';

/**
 * 会话独立 Worktree 定向单测（B3-2）。
 *
 * 口径与团队副本一致：**临时真 git 仓实测**——worktree add/remove、脏副本、未提交改动
 * 这些行为只有真 git 才成立，用假 git 测等于测了自己写的 if。
 * 只有「机器上没装 git」这类外部环境不配合的分支用注入的假端口。
 *
 * 生产库零触碰：所有仓库与副本都建在 os.tmpdir() 下，结束后清理。
 */

afterAll(() => {
  disposeWin32HandleWorker();
});

interface Sandbox {
  root: string;
  dataDir: string;
  repo: string;
  worktreeRoot: string;
  cleanup(): void;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-c', 'core.longpaths=true', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 60_000,
  });
}

function createSandbox(prefix = 'jsll-session-wt-'): Sandbox {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dataDir = path.join(root, 'storage');
  const repo = path.join(root, 'repo');
  const worktreeRoot = path.join(root, SESSION_WORKTREE_ROOT_DIR_NAME);
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.email', 'wt-test@example.com']);
  git(repo, ['config', 'user.name', 'Worktree Test']);
  git(repo, ['config', 'core.longpaths', 'true']);
  git(repo, ['config', 'core.autocrlf', 'false']);
  fs.writeFileSync(path.join(repo, 'README.md'), 'base\n', 'utf8');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-m', 'base']);
  return {
    root,
    dataDir,
    repo,
    worktreeRoot,
    cleanup() {
      try {
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      } catch {
        // Windows 上 git 句柄释放有抖动：临时目录交给系统回收，不让清理抖动判红。
      }
    },
  };
}

/** 内存版 `app_state` 端口：记录每个键的写入历史，供「禁悬空写入」断言用。 */
function statePort() {
  const store = new Map<string, unknown>();
  const writes: Array<{ key: string; value: unknown }> = [];
  return {
    store,
    writes,
    getAppState: (key: string) => store.get(key) ?? null,
    setAppState: (key: string, value: unknown) => {
      writes.push({ key, value });
      store.set(key, value);
    },
  };
}

function manager(sb: Sandbox, over: {
  state?: ReturnType<typeof statePort>;
  git?: GitRunner;
  closeSessionTerminals?: (sessionId: string) => void | Promise<void>;
} = {}): SessionWorktreeManager {
  return new SessionWorktreeManager({
    dataDir: sb.dataDir,
    dbPath: path.join(sb.dataDir, 'jiushililu.db'),
    rootDir: sb.worktreeRoot,
    state: over.state ?? statePort(),
    ...(over.git ? { git: over.git } : {}),
    ...(over.closeSessionTerminals ? { closeSessionTerminals: over.closeSessionTerminals } : {}),
  });
}

const missingGitRunner: GitRunner = {
  async run() {
    return { ok: false, code: 127, stdout: '', stderr: 'git: command not found' };
  },
};

// ---------------------------------------------------------------- 1. 落点

describe('副本落点：必须避开数据目录、%APPDATA%/%LOCALAPPDATA% 与 L0/L1', () => {
  test('默认落点是数据目录的同级目录，不在数据目录之内', () => {
    const root = resolveSessionWorktreeRoot(path.join(os.tmpdir(), 'jsll-some-app', 'storage'));
    expect(path.basename(root)).toBe(SESSION_WORKTREE_ROOT_DIR_NAME);
    expect(path.dirname(root)).toBe(path.dirname(path.join(os.tmpdir(), 'jsll-some-app', 'storage')));
  });

  test('返回的根既不落在数据目录之内，也不把数据目录包进来（两个方向都判）', () => {
    for (const base of [
      path.join(os.tmpdir(), 'jsll-some-app', 'storage'),
      os.homedir(),
      path.join(os.homedir(), 'JiushililuData'),
    ]) {
      const root = resolveSessionWorktreeRoot(base);
      const resolvedBase = path.resolve(base);
      // 根在数据目录里 = 副本与数据库同处一个笼子；根包住数据目录 = 副本树里含数据库。
      expect(root.toLowerCase().startsWith(`${resolvedBase.toLowerCase()}${path.sep}`)).toBe(false);
      expect(resolvedBase.toLowerCase().startsWith(`${root.toLowerCase()}${path.sep}`)).toBe(false);
      expect(root.toLowerCase()).not.toBe(resolvedBase.toLowerCase());
    }
  });

  test('%APPDATA% / %LOCALAPPDATA% 之内的候选一律不可用（连 %LOCALAPPDATA% 都避开）', () => {
    const saved = { APPDATA: process.env.APPDATA, LOCALAPPDATA: process.env.LOCALAPPDATA };
    try {
      const appData = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-appdata-'));
      process.env.APPDATA = appData;
      process.env.LOCALAPPDATA = path.join(appData, 'Local');
      // 数据目录在 %APPDATA% 之下 → 同级候选必然落在 %APPDATA% 里，必须回退。
      const root = resolveSessionWorktreeRoot(path.join(appData, 'jiushililu', 'storage'));
      expect(root.toLowerCase().startsWith(path.resolve(appData).toLowerCase())).toBe(false);
      expect(path.basename(root)).toBe(SESSION_WORKTREE_ROOT_DIR_NAME);
    } finally {
      if (saved.APPDATA === undefined) delete process.env.APPDATA;
      else process.env.APPDATA = saved.APPDATA;
      if (saved.LOCALAPPDATA === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = saved.LOCALAPPDATA;
    }
  });

  test('两条候选都不可用时抛错，绝不静默挑一个', () => {
    const saved = { APPDATA: process.env.APPDATA, LOCALAPPDATA: process.env.LOCALAPPDATA };
    try {
      const home = os.homedir();
      // 把用户主目录整个标成 %APPDATA%：数据目录取主目录下的子目录时，
      // 同级候选与回退候选都落在主目录里，双双出局 —— 此时只能抛错。
      process.env.APPDATA = home;
      process.env.LOCALAPPDATA = home;
      expect(() => resolveSessionWorktreeRoot(path.join(home, 'JiushililuData')))
        .toThrow(/无法确定会话独立副本的落点/);
    } finally {
      if (saved.APPDATA === undefined) delete process.env.APPDATA;
      else process.env.APPDATA = saved.APPDATA;
      if (saved.LOCALAPPDATA === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = saved.LOCALAPPDATA;
    }
  });
});

// ---------------------------------------------------------------- 2. 创建

describe('创建：分支名原样保留，失败一律 fail-closed', () => {
  test('分支名里的斜杠原样保留，且不变成目录层级', async () => {
    const sb = createSandbox();
    try {
      const m = manager(sb);
      const created = await m.create({ projectRoot: sb.repo, branch: 'feat/独立副本' });
      expect(created.branch).toBe('feat/独立副本');
      // 目录名与分支名解耦：斜杠不能变成两层目录。
      expect(path.dirname(created.path)).toBe(path.join(sb.worktreeRoot, 'sessions'));
      expect(created.path.startsWith(path.join(sb.worktreeRoot, 'sessions'))).toBe(true);
      // 真 git 复核：副本确实切到了这个分支，而不是别的引用。
      expect(git(created.path, ['rev-parse', '--abbrev-ref', 'HEAD']).trim()).toBe('feat/独立副本');
      // 主仓工作区一个字节都没动。
      expect(git(sb.repo, ['rev-parse', '--abbrev-ref', 'HEAD']).trim()).toBe('main');
    } finally {
      sb.cleanup();
    }
  });

  test('没装 git 时抛错且不降级回主仓', async () => {
    const sb = createSandbox();
    try {
      const m = manager(sb, { git: missingGitRunner });
      await expect(m.create({ projectRoot: sb.repo, branch: 'feat/x' })).rejects.toThrow(/未降级回主仓/);
      // 没有留下任何副本目录。
      expect(fs.existsSync(path.join(sb.worktreeRoot, 'sessions'))).toBe(false);
    } finally {
      sb.cleanup();
    }
  });

  test('项目不是 git 仓库时抛错且不降级回主仓', async () => {
    const sb = createSandbox();
    try {
      const plain = path.join(sb.root, 'plain');
      fs.mkdirSync(plain, { recursive: true });
      const m = manager(sb);
      await expect(m.create({ projectRoot: plain, branch: 'feat/x' })).rejects.toThrow(/不是 git 仓库/);
      expect(fs.existsSync(path.join(sb.worktreeRoot, 'sessions'))).toBe(false);
    } finally {
      sb.cleanup();
    }
  });

  test('分支已存在时抛错，不落空壳副本，主仓不受影响', async () => {
    const sb = createSandbox();
    try {
      git(sb.repo, ['branch', 'feat/已存在']);
      const m = manager(sb);
      await expect(m.create({ projectRoot: sb.repo, branch: 'feat/已存在' })).rejects.toThrow(/未降级回主仓/);
      expect(fs.existsSync(path.join(sb.worktreeRoot, 'sessions', 'wt-'))).toBe(false);
      // 主仓里那个分支还在，且没有被 worktree 登记带走。
      expect(git(sb.repo, ['branch', '--list', 'feat/已存在']).trim()).toContain('feat/已存在');
    } finally {
      sb.cleanup();
    }
  });

  test('非法分支名交给 git 判，前导 - 单独先拒（避免被当成选项）', async () => {
    const sb = createSandbox();
    try {
      const m = manager(sb);
      await expect(m.create({ projectRoot: sb.repo, branch: '-b' })).rejects.toThrow(/不能以 - 开头/);
      await expect(m.create({ projectRoot: sb.repo, branch: 'feat..bar' })).rejects.toThrow(/分支名不合法/);
      expect(fs.existsSync(path.join(sb.worktreeRoot, 'sessions'))).toBe(false);
    } finally {
      sb.cleanup();
    }
  });
});

// ---------------------------------------------------------------- 3. 清理与永删

describe('清理与永删：先关终端，有改动就不删', () => {
  test('干净副本可清理：先关终端，目录真删，元数据标记 cleanedAt', async () => {
    const sb = createSandbox();
    try {
      const state = statePort();
      const closed: string[] = [];
      const m = manager(sb, { state, closeSessionTerminals: (id) => { closed.push(id); } });
      const created = await m.create({ projectRoot: sb.repo, branch: 'feat/clean' });
      const info = m.bindSession('sess_clean', created);
      expect(info.cleanedAt).toBeNull();

      const cleaned = await m.cleanup({ sessionId: 'sess_clean', force: false });
      expect(closed).toEqual(['sess_clean']);
      expect(fs.existsSync(created.path)).toBe(false);
      expect(cleaned?.cleanedAt).toBeTruthy();
      // 元数据留着供顶栏显示「已清理」，不是清空。
      expect(state.store.get(sessionWorktreeStateKey('sess_clean'))).toMatchObject({ cleanedAt: cleaned?.cleanedAt });
    } finally {
      sb.cleanup();
    }
  });

  test('有未提交改动且未 force：报错且一个字节都不删，目录与改动都还在', async () => {
    const sb = createSandbox();
    try {
      const state = statePort();
      const m = manager(sb, { state });
      const created = await m.create({ projectRoot: sb.repo, branch: 'feat/dirty' });
      m.bindSession('sess_dirty', created);
      fs.writeFileSync(path.join(created.path, '未提交.txt'), '还没提交\n', 'utf8');

      await expect(m.cleanup({ sessionId: 'sess_dirty', force: false })).rejects.toThrow(/未提交的改动/);
      expect(fs.existsSync(created.path)).toBe(true);
      expect(fs.readFileSync(path.join(created.path, '未提交.txt'), 'utf8')).toBe('还没提交\n');
      // 没有写 cleanedAt：没清理成功就不能宣称已清理。
      expect(state.store.get(sessionWorktreeStateKey('sess_dirty'))).toMatchObject({ cleanedAt: null });

      // 用户确认放弃后才真删。
      const cleaned = await m.cleanup({ sessionId: 'sess_dirty', force: true });
      expect(fs.existsSync(created.path)).toBe(false);
      expect(cleaned?.cleanedAt).toBeTruthy();
    } finally {
      sb.cleanup();
    }
  });

  test('会话永久删除：干净副本删目录并清元数据；有改动则保留目录、只清元数据', async () => {
    const sb = createSandbox();
    try {
      const state = statePort();
      const closed: string[] = [];
      const m = manager(sb, { state, closeSessionTerminals: (id) => { closed.push(id); } });

      const clean = await m.create({ projectRoot: sb.repo, branch: 'feat/purge-clean' });
      m.bindSession('sess_purge_clean', clean);
      const cleanResult = await m.purgeForPermanentDelete('sess_purge_clean');
      expect(closed).toContain('sess_purge_clean');
      expect(cleanResult.removed).toBe(clean.path);
      expect(fs.existsSync(clean.path)).toBe(false);
      // 元数据必须清掉：否则 `app_state` 里会留一条指向不存在目录的记录。
      expect(state.store.get(sessionWorktreeStateKey('sess_purge_clean'))).toBeNull();

      const dirty = await m.create({ projectRoot: sb.repo, branch: 'feat/purge-dirty' });
      m.bindSession('sess_purge_dirty', dirty);
      fs.writeFileSync(path.join(dirty.path, '要捞回来的.txt'), '还没提交\n', 'utf8');
      const dirtyResult = await m.purgeForPermanentDelete('sess_purge_dirty');
      // 永删不可逆：不替用户做「丢掉未提交改动」的决定。
      expect(dirtyResult.removed).toBeNull();
      expect(dirtyResult.preservedReason).toContain('未提交的改动');
      expect(fs.existsSync(dirty.path)).toBe(true);
      expect(fs.readFileSync(path.join(dirty.path, '要捞回来的.txt'), 'utf8')).toBe('还没提交\n');
      expect(state.store.get(sessionWorktreeStateKey('sess_purge_dirty'))).toBeNull();
    } finally {
      sb.cleanup();
    }
  });

  test('cleanedAt 禁悬空写入：没有元数据、或已清理过的副本再清理都不产生新写入', async () => {
    const sb = createSandbox();
    try {
      const state = statePort();
      const m = manager(sb, { state });
      const created = await m.create({ projectRoot: sb.repo, branch: 'feat/once' });
      m.bindSession('sess_once', created);
      await m.cleanup({ sessionId: 'sess_once', force: false });
      const writesAfterFirst = state.writes.length;

      // 第二次清理：已清理过的副本直接返回原信息，不再写一次 cleanedAt。
      const again = await m.cleanup({ sessionId: 'sess_once', force: false });
      expect(again?.cleanedAt).toBeTruthy();
      expect(state.writes.length).toBe(writesAfterFirst);

      // 从没绑过副本的会话：返回 null，不凭空写元数据。
      expect(await m.cleanup({ sessionId: 'sess_never', force: true })).toBeNull();
      expect(m.readInfo('sess_never')).toBeNull();
      expect(state.writes.some((write) => write.key === sessionWorktreeStateKey('sess_never'))).toBe(false);
    } finally {
      sb.cleanup();
    }
  });

  test('绑定会话 id 必须是安全形状，越界 id 一律拒绝落盘', async () => {
    const sb = createSandbox();
    try {
      const state = statePort();
      const m = manager(sb, { state });
      const created = await m.create({ projectRoot: sb.repo, branch: 'feat/bind' });
      const base: Omit<SessionWorktreeInfo, 'sessionId'> = {
        path: created.path, branch: created.branch, mainRepo: created.mainRepo,
        createdAt: created.createdAt, cleanedAt: null,
      };
      for (const bad of ['../escape', 'a/b', '', 'x'.repeat(129)]) {
        expect(() => m.bindSession(bad, base)).toThrow(/会话 id 无法安全落盘/);
      }
      expect(state.writes).toHaveLength(0);
      // 合法 id 正常落盘。
      expect(m.bindSession('sess_ok-1', base).sessionId).toBe('sess_ok-1');
    } finally {
      sb.cleanup();
    }
  });
});
