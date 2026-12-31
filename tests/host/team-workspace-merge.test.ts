import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, test } from 'vitest';
import { TEST_DIR_MARKER_FILE } from '../../src/core/paths.js';
import { disposeWin32HandleWorker } from '../../src/core/security/index.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { TeamService } from '../../src/core/team-service.js';
import { createTeamWorkspaceManager, releaseWorkspaceForMemberDetailed, type GitRunner } from '../../src/host/team-workspace.js';
import { MutableClock } from '../core/test-helpers.js';

/**
 * P1 回归：merge 不得谎报成功（e2e-accept #212 实锤的「静默丢活」）。
 *
 * 原缺陷：成员只改不提交时，`git merge` 打印「Already up to date.」并 exit 0，
 * 我们把退出码 0 当成功报 `merged:true`，主副本零变化；随后 kill 清副本 → 改动永久蒸发。
 *
 * 这份测试专盯「成功判据」与「防丢活护栏」，与 team-workspace.test.ts 的分工是：
 * 那边验构建/释放/合并的基本通路，这边只验这条 P1 修复的四个验收口径（e2e-accept 给的）。
 * 断言文件内容与 HEAD，不只断言返回值 —— 返回值是我们自己写的，文件与 HEAD 才是事实。
 */

afterAll(() => {
  disposeWin32HandleWorker();
});

function sandbox(): { root: string; dataDir: string; workspaceDir: string; wsRoot: string; cleanup(): void } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-merge-p1-'));
  const dataDir = path.join(root, 'storage');
  const workspaceDir = path.join(root, 'workspace');
  const wsRoot = path.join(root, 'team-workspaces');
  for (const dir of [dataDir, workspaceDir, wsRoot]) fs.mkdirSync(dir, { recursive: true });
  return {
    root,
    dataDir,
    workspaceDir,
    wsRoot,
    cleanup() {
      try {
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      } catch {
        // Windows 句柄抖动：临时目录由系统回收
      }
    },
  };
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-c', 'core.longpaths=true', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 60_000,
  });
}

function headOf(repo: string): string {
  return git(repo, ['rev-parse', 'HEAD']).trim();
}

function initRepo(dir: string, files: Record<string, string> = { 'README.md': 'base\n' }): string {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 'merge-p1@example.com']);
  git(dir, ['config', 'user.name', 'Merge P1']);
  git(dir, ['config', 'core.longpaths', 'true']);
  git(dir, ['config', 'core.autocrlf', 'false']);
  for (const [name, content] of Object.entries(files)) {
    const target = path.join(dir, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content.replace(/\r\n/g, '\n'), 'utf8');
  }
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-m', 'base']);
  return dir;
}

function readText(file: string): string {
  return fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
}

function mgr(sb: ReturnType<typeof sandbox>) {
  return createTeamWorkspaceManager({
    dataDir: sb.dataDir,
    dbPath: path.join(sb.dataDir, 'jiushililu.db'),
    rootDir: sb.wsRoot,
  });
}

describe('P1 验收①：成员只改不提交 → 拒绝合并并点名未提交改动，主副本零变化', () => {
  test('share：未提交的改动不许被当成「已合并」，主副本内容与 HEAD 都不动', async () => {
    const sb = sandbox();
    try {
      const main = initRepo(sb.workspaceDir);
      const m = mgr(sb);
      const member = await m.provision({
        teamId: 'p1_share',
        memberName: 'alice',
        requestedMode: 'share',
        coordinatorWorkspaceRoot: main,
      });

      // 只改不提交 —— 这正是 e2e 里踩到的默认路径
      fs.writeFileSync(path.join(member.workspacePath, 'feature.txt'), 'work in progress\n', 'utf8');
      const mainHeadBefore = headOf(main);

      const result = await m.mergeBranch({
        teamId: 'p1_share',
        memberName: 'alice',
        workspaceMode: 'share',
        memberWorkspacePath: member.workspacePath,
        mainWorkspaceRoot: main,
      });

      expect(result.merged).toBe(false);
      // 人话要点名「未提交」，且不出现 porcelain / dirty / worktree 这类术语
      expect(result.message).toContain('未提交');
      expect(result.message).toMatch(/提交后再合并/);
      expect(result.message).not.toMatch(/porcelain|dirty|worktree/i);
      // 事实核对：主副本没这个文件，HEAD 没动
      expect(fs.existsSync(path.join(main, 'feature.txt'))).toBe(false);
      expect(headOf(main)).toBe(mainHeadBefore);
      // 成员的活还在（没被顺手删掉）
      expect(readText(path.join(member.workspacePath, 'feature.txt'))).toBe('work in progress\n');
    } finally {
      sb.cleanup();
    }
  });

  test('branch：独立克隆里未提交的改动同样拦住合并', async () => {
    const sb = sandbox();
    try {
      const main = initRepo(sb.workspaceDir);
      const m = mgr(sb);
      const member = await m.provision({
        teamId: 'p1_branch',
        memberName: 'bob',
        requestedMode: 'branch',
        coordinatorWorkspaceRoot: main,
      });
      fs.writeFileSync(path.join(member.workspacePath, 'wip.txt'), 'wip\n', 'utf8');

      const result = await m.mergeBranch({
        teamId: 'p1_branch',
        memberName: 'bob',
        workspaceMode: 'branch',
        memberWorkspacePath: member.workspacePath,
        mainWorkspaceRoot: main,
      });
      expect(result.merged).toBe(false);
      expect(result.message).toContain('未提交');
      expect(fs.existsSync(path.join(main, 'wip.txt'))).toBe(false);
    } finally {
      sb.cleanup();
    }
  });
});

describe('P1 验收②：提交后合并真成功 → 文件真变 + HEAD 前进 + --no-ff 合并提交', () => {
  test('share：文件内容落地、HEAD 前进、且有一条双父提交', async () => {
    const sb = sandbox();
    try {
      const main = initRepo(sb.workspaceDir);
      const m = mgr(sb);
      const member = await m.provision({
        teamId: 'p1_ok',
        memberName: 'alice',
        requestedMode: 'share',
        coordinatorWorkspaceRoot: main,
      });

      fs.writeFileSync(path.join(member.workspacePath, 'done.txt'), 'done\n', 'utf8');
      git(member.workspacePath, ['add', '-A']);
      git(member.workspacePath, ['commit', '-m', 'member work']);

      const mainHeadBefore = headOf(main);
      const result = await m.mergeBranch({
        teamId: 'p1_ok',
        memberName: 'alice',
        workspaceMode: 'share',
        memberWorkspacePath: member.workspacePath,
        mainWorkspaceRoot: main,
      });

      expect(result.merged).toBe(true);
      expect(readText(path.join(main, 'done.txt'))).toBe('done\n');
      const mainHeadAfter = headOf(main);
      expect(mainHeadAfter).not.toBe(mainHeadBefore);
      // --no-ff 的结构证据：合并提交有两个父
      const parents = git(main, ['rev-list', '--parents', '-n', '1', 'HEAD']).trim().split(/\s+/);
      expect(parents.length).toBe(3); // 自身 + 2 个父
      // 零 push 的结构证据：仓里没有远端
      expect(git(main, ['remote']).trim()).toBe('');
    } finally {
      sb.cleanup();
    }
  });
});

describe('P1 验收③：同行冲突 → 如实报冲突，abort 后主副本还原且无 MERGE_HEAD', () => {
  test('冲突文件被点名，主副本内容/HEAD/工作区状态全部回到合并前', async () => {
    const sb = sandbox();
    try {
      const main = initRepo(sb.workspaceDir, { 'README.md': 'base\n' });
      const m = mgr(sb);
      const member = await m.provision({
        teamId: 'p1_conflict',
        memberName: 'alice',
        requestedMode: 'share',
        coordinatorWorkspaceRoot: main,
      });

      fs.writeFileSync(path.join(member.workspacePath, 'README.md'), 'member version\n', 'utf8');
      git(member.workspacePath, ['add', '-A']);
      git(member.workspacePath, ['commit', '-m', 'member edit']);

      fs.writeFileSync(path.join(main, 'README.md'), 'main version\n', 'utf8');
      git(main, ['add', '-A']);
      git(main, ['commit', '-m', 'main edit']);

      const mainHeadBefore = headOf(main);
      const result = await m.mergeBranch({
        teamId: 'p1_conflict',
        memberName: 'alice',
        workspaceMode: 'share',
        memberWorkspacePath: member.workspacePath,
        mainWorkspaceRoot: main,
      });

      expect(result.merged).toBe(false);
      expect(result.message).toContain('冲突');
      expect(result.message).toContain('README.md');
      expect(headOf(main)).toBe(mainHeadBefore);
      expect(readText(path.join(main, 'README.md'))).toBe('main version\n');
      expect(git(main, ['status', '--porcelain']).trim()).toBe('');
      expect(fs.existsSync(path.join(main, '.git', 'MERGE_HEAD'))).toBe(false);
    } finally {
      sb.cleanup();
    }
  });
});

describe('P1 验收④：no-op 祖先 → false + 「没有新的提交可合并」，绝不报成功', () => {
  test('成员分支的提交已在主副本里：merged=false 且文案明确说「没有新的提交」', async () => {
    const sb = sandbox();
    try {
      const main = initRepo(sb.workspaceDir);
      const m = mgr(sb);
      const member = await m.provision({
        teamId: 'p1_noop',
        memberName: 'alice',
        requestedMode: 'share',
        coordinatorWorkspaceRoot: main,
      });

      // 提交 → 合并一次（这时真成功）
      fs.writeFileSync(path.join(member.workspacePath, 'once.txt'), 'once\n', 'utf8');
      git(member.workspacePath, ['add', '-A']);
      git(member.workspacePath, ['commit', '-m', 'first']);
      const first = await m.mergeBranch({
        teamId: 'p1_noop',
        memberName: 'alice',
        workspaceMode: 'share',
        memberWorkspacePath: member.workspacePath,
        mainWorkspaceRoot: main,
      });
      expect(first.merged).toBe(true);

      // 再合一次：没有任何新提交 —— 以前这里会被 git 的 exit 0 骗成 merged:true
      const mainHeadBefore = headOf(main);
      const second = await m.mergeBranch({
        teamId: 'p1_noop',
        memberName: 'alice',
        workspaceMode: 'share',
        memberWorkspacePath: member.workspacePath,
        mainWorkspaceRoot: main,
      });

      expect(second.merged).toBe(false);
      expect(second.message).toContain('没有新的提交');
      // 主副本不能因为一次 no-op 合并多出一条空合并提交
      expect(headOf(main)).toBe(mainHeadBefore);
    } finally {
      sb.cleanup();
    }
  });
});

describe('P1 裁决③：kill 前防丢活护栏（有未提交改动不静默删）', () => {
  test('脏副本：releaseGuarded 拒绝删除并给出文件数与确认提示，磁盘原样', async () => {
    const sb = sandbox();
    try {
      const main = initRepo(sb.workspaceDir);
      const m = mgr(sb);
      const member = await m.provision({
        teamId: 'p1_guard',
        memberName: 'alice',
        requestedMode: 'branch',
        coordinatorWorkspaceRoot: main,
      });
      fs.writeFileSync(path.join(member.workspacePath, 'keep-me.txt'), 'precious\n', 'utf8');
      fs.writeFileSync(path.join(member.workspacePath, 'README.md'), 'edited\n', 'utf8');

      const outcome = await m.releaseGuarded({
        teamId: 'p1_guard',
        memberName: 'alice',
        workspaceMode: 'branch',
        workspacePath: member.workspacePath,
      });

      expect(outcome.released).toBeNull();
      expect(outcome.requiresConfirmation).toBe(true);
      expect(outcome.dirtyCount).toBeGreaterThanOrEqual(2);
      expect(outcome.message).toContain('未提交');
      expect(outcome.message).toContain('无法恢复');
      // 一字未删
      expect(readText(path.join(member.workspacePath, 'keep-me.txt'))).toBe('precious\n');
      expect(fs.existsSync(member.workspacePath)).toBe(true);
    } finally {
      sb.cleanup();
    }
  });

  test('干净副本：releaseGuarded 正常清理并返回路径', async () => {
    const sb = sandbox();
    try {
      const main = initRepo(sb.workspaceDir);
      const m = mgr(sb);
      const member = await m.provision({
        teamId: 'p1_clean',
        memberName: 'bob',
        requestedMode: 'branch',
        coordinatorWorkspaceRoot: main,
      });
      const outcome = await m.releaseGuarded({
        teamId: 'p1_clean',
        memberName: 'bob',
        workspaceMode: 'branch',
        workspacePath: member.workspacePath,
      });
      expect(outcome.released).toBe(member.workspacePath);
      expect(outcome.requiresConfirmation).toBe(false);
      expect(outcome.dirtyCount).toBe(0);
      expect(fs.existsSync(member.workspacePath)).toBe(false);
    } finally {
      sb.cleanup();
    }
  });

  test('已提交但未合并的副本：clean，可以清理（提交丢了才是问题，未合并是用户的选择）', async () => {
    const sb = sandbox();
    try {
      const main = initRepo(sb.workspaceDir);
      const m = mgr(sb);
      const member = await m.provision({
        teamId: 'p1_committed',
        memberName: 'carol',
        requestedMode: 'share',
        coordinatorWorkspaceRoot: main,
      });
      fs.writeFileSync(path.join(member.workspacePath, 'committed.txt'), 'ok\n', 'utf8');
      git(member.workspacePath, ['add', '-A']);
      git(member.workspacePath, ['commit', '-m', 'committed work']);

      const outcome = await m.releaseGuarded({
        teamId: 'p1_committed',
        memberName: 'carol',
        workspaceMode: 'share',
        workspacePath: member.workspacePath,
      });
      // 已提交 ⇒ 没有「未提交的活」会被蒸发 ⇒ 允许清理（分支提交仍在主仓对象库，可事后取回）
      expect(outcome.requiresConfirmation).toBe(false);
      expect(outcome.released).toBe(member.workspacePath);
    } finally {
      sb.cleanup();
    }
  });
});

describe('P1 裁决③补：kill 同步钩子真的拦住了脏副本（不是只有 async 版才拦）', () => {
  test('releaseSync：脏副本返回 null 且磁盘原样——这条才是真实 kill 走的路', async () => {
    const sb = sandbox();
    try {
      const main = initRepo(sb.workspaceDir);
      const m = mgr(sb);
      const member = await m.provision({
        teamId: 'p1_sync_dirty',
        memberName: 'alice',
        requestedMode: 'branch',
        coordinatorWorkspaceRoot: main,
      });
      fs.writeFileSync(path.join(member.workspacePath, 'unsaved.txt'), 'do not lose me\n', 'utf8');

      // releaseSync 是 TeamService.releaseWorkspace 钩子实际调用的那条路
      const released = m.releaseSync({
        teamId: 'p1_sync_dirty',
        memberName: 'alice',
        workspaceMode: 'branch',
        workspacePath: member.workspacePath,
      });

      expect(released).toBeNull();
      // 一字未删（这是「静默丢活」的反面）
      expect(fs.existsSync(member.workspacePath)).toBe(true);
      expect(readText(path.join(member.workspacePath, 'unsaved.txt'))).toBe('do not lose me\n');
    } finally {
      sb.cleanup();
    }
  });

  test('releaseSync：干净副本照常清理（护栏不能把正常清理也拦死）', async () => {
    const sb = sandbox();
    try {
      const main = initRepo(sb.workspaceDir);
      const m = mgr(sb);
      const member = await m.provision({
        teamId: 'p1_sync_clean',
        memberName: 'bob',
        requestedMode: 'branch',
        coordinatorWorkspaceRoot: main,
      });
      const released = m.releaseSync({
        teamId: 'p1_sync_clean',
        memberName: 'bob',
        workspaceMode: 'branch',
        workspacePath: member.workspacePath,
      });
      expect(released).toBe(member.workspacePath);
      const deadline = Date.now() + 15_000;
      while (fs.existsSync(member.workspacePath) && Date.now() < deadline) {
        await new Promise<void>((resolve) => setTimeout(resolve, 50));
      }
      expect(fs.existsSync(member.workspacePath)).toBe(false);
    } finally {
      sb.cleanup();
    }
  });

  test('precheckUncommitted：非 git 目录按「有活」处理（fail-closed，不因探测失败就删）', async () => {
    const sb = sandbox();
    try {
      const plain = path.join(sb.root, 'not-a-repo');
      fs.mkdirSync(plain, { recursive: true });
      fs.writeFileSync(path.join(plain, 'file.txt'), 'x\n', 'utf8');
      const m = mgr(sb);
      const pre = m.precheckUncommitted(plain);
      expect(pre.dirty).toBe(true);
      expect(pre.warning).toBeTruthy();
      expect(fs.existsSync(path.join(plain, 'file.txt'))).toBe(true);
    } finally {
      sb.cleanup();
    }
  });

  test('Detailed 变体：脏副本带回警示文案（宿主据此写系统行/确认弹窗）', async () => {
    const sb = sandbox();
    try {
      const main = initRepo(sb.workspaceDir);
      const m = mgr(sb);
      const member = await m.provision({
        teamId: 'p1_detailed',
        memberName: 'carol',
        requestedMode: 'branch',
        coordinatorWorkspaceRoot: main,
      });
      fs.writeFileSync(path.join(member.workspacePath, 'pending.txt'), 'pending\n', 'utf8');

      const outcome = releaseWorkspaceForMemberDetailed(m, {
        teamId: 'p1_detailed',
        name: 'carol',
        workspaceMode: member.mode,
        workspacePath: member.workspacePath,
      });
      expect(outcome.released).toBeNull();
      expect(outcome.warning).toBeTruthy();
      expect(outcome.warning).toContain('未提交');
      expect(outcome.warning).toContain('已保留副本');
      // inherit 成员：没有副本，不该给一条无意义警示
      const inheritOutcome = releaseWorkspaceForMemberDetailed(m, {
        teamId: 'p1_detailed',
        name: 'plain',
        workspaceMode: 'inherit',
        workspacePath: main,
      });
      expect(inheritOutcome.released).toBeNull();
      expect(inheritOutcome.warning).toBeNull();
    } finally {
      sb.cleanup();
    }
  });
});

describe('verifier #229 P2 跟进：Detailed 变体的措辞与计数（不许替未完成的事实背书）', () => {
  test('干净副本：message 说「已发起清理」而不是「已清理」（同步返回时后台删除还没落地）', async () => {
    const sb = sandbox();
    try {
      const main = initRepo(sb.workspaceDir);
      const m = mgr(sb);
      const member = await m.provision({
        teamId: 'p2_wording',
        memberName: 'alice',
        requestedMode: 'branch',
        coordinatorWorkspaceRoot: main,
      });
      const outcome = releaseWorkspaceForMemberDetailed(m, {
        teamId: 'p2_wording',
        name: 'alice',
        workspaceMode: member.mode,
        workspacePath: member.workspacePath,
      });
      expect(outcome.released).toBe(member.workspacePath);
      expect(outcome.warning).toBeNull();
      expect(outcome.uncommittedCount).toBe(0);
      // 措辞：发起 ≠ 完成（统一表述为「副本清理已发起」）
      expect(outcome.message).toContain('副本清理已发起');
      expect(outcome.message).not.toMatch(/副本已清理/);
      expect(outcome.message).toContain(member.workspacePath);
    } finally {
      sb.cleanup();
    }
  });

  test('脏副本：uncommittedCount 是真条数（确认弹窗要用它写「有 N 处」）', async () => {
    const sb = sandbox();
    try {
      const main = initRepo(sb.workspaceDir);
      const m = mgr(sb);
      const member = await m.provision({
        teamId: 'p2_count',
        memberName: 'bob',
        requestedMode: 'branch',
        coordinatorWorkspaceRoot: main,
      });
      // 造恰好 3 处：改 1 个已跟踪文件 + 新增 2 个未跟踪文件
      fs.writeFileSync(path.join(member.workspacePath, 'README.md'), 'edited\n', 'utf8');
      fs.writeFileSync(path.join(member.workspacePath, 'new-a.txt'), 'a\n', 'utf8');
      fs.writeFileSync(path.join(member.workspacePath, 'new-b.txt'), 'b\n', 'utf8');

      const outcome = releaseWorkspaceForMemberDetailed(m, {
        teamId: 'p2_count',
        name: 'bob',
        workspaceMode: member.mode,
        workspacePath: member.workspacePath,
      });
      expect(outcome.released).toBeNull();
      expect(outcome.uncommittedCount).toBe(3);
      expect(outcome.warning).toContain('3 处未提交');
      expect(outcome.warning).toContain(member.workspacePath);
      // message 与 warning 同源，宿主贴哪个都一致（不会一处说保留一处说已清理）
      expect(outcome.message).toBe(outcome.warning);
      // 磁盘一字未动
      expect(readText(path.join(member.workspacePath, 'new-a.txt'))).toBe('a\n');
    } finally {
      sb.cleanup();
    }
  });

  test('inherit 成员：四个字段全空/零，不给用户无意义的警示', async () => {
    const sb = sandbox();
    try {
      const main = initRepo(sb.workspaceDir);
      const outcome = releaseWorkspaceForMemberDetailed(mgr(sb), {
        teamId: 'p2_inherit',
        name: 'plain',
        workspaceMode: 'inherit',
        workspacePath: main,
      });
      expect(outcome).toEqual({
        released: null,
        warning: null,
        uncommittedCount: 0,
        message: null,
      });
    } finally {
      sb.cleanup();
    }
  });
});

/**
 * 真入口接线验证（自查补的缺口）。
 *
 * 为什么必须有这一组：上面所有 kill 护栏用例都是**直接调 `releaseSync` / `releaseGuarded`**，
 * 那只证明「函数本身会拦」，不证明「kill 真的会调到它」。
 * 若宿主把钩子接错（接成无条件 `release`、或压根没接），上面的用例**照样全绿**——
 * 这正是本轮全组反复踩的「测了实现、没测接线」（tools-provider #239 / verifier #234 同型）。
 *
 * 这里走 `TeamService.killMember` 真入口 + 真 TeamWorkspaceManager + 真 git 副本，
 * 断言磁盘事实（文件内容还在 / 目录消失），不只断返回值。
 */
describe('真入口：TeamService.killMember 经钩子调到防丢活护栏', () => {
  interface KillHarness {
    storage: SqliteStorage;
    service: TeamService;
    manager: ReturnType<typeof createTeamWorkspaceManager>;
    teamId: string;
    main: string;
    cleanup(): void;
  }

  function killSetup(): KillHarness {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-kill-wire-'));
    const dataDir = path.join(root, 'storage');
    const workspaceDir = path.join(root, 'workspace');
    const wsRoot = path.join(root, 'team-workspaces');
    for (const dir of [dataDir, workspaceDir, wsRoot]) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, TEST_DIR_MARKER_FILE), 'isolated-test\n', 'utf8');
    const main = initRepo(workspaceDir, { 'README.md': 'base\n' });

    const clock = new MutableClock();
    const storage = new SqliteStorage({
      dataDir,
      workspaceRoots: [workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const manager = createTeamWorkspaceManager({
      dataDir,
      dbPath: path.join(dataDir, 'jiushililu.db'),
      rootDir: wsRoot,
    });
    const service = new TeamService({
      storage,
      clock,
      // 真 manager，不是桩：provision 真建 git 副本
      provisionWorkspace: (input) => {
        manager.registerProtectedWorkspace(input.coordinatorWorkspaceRoot);
        return manager.provision(input);
      },
      // 与生产 app-runtime 同款接法（Detailed 变体 → 取 released）
      releaseWorkspace: (member) => releaseWorkspaceForMemberDetailed(manager, member).released,
    });
    const coordinator = storage.createSession({ title: '协调会话', workspaceRoot: main });
    const team = service.createTeam({ coordinatorSessionId: coordinator.id, title: 'kill 接线队' });
    return {
      storage,
      service,
      manager,
      teamId: team.id,
      main,
      cleanup: () => {
        storage.close();
        try {
          fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
        } catch {
          // Windows 句柄抖动，系统回收
        }
      },
    };
  }

  test('脏副本经 killMember：副本保留、未提交文件内容原样、releasedWorkspace 为 null', async () => {
    const h = killSetup();
    try {
      const member = await h.service.addMember({
        teamId: h.teamId,
        name: 'dirty-one',
        brief: '改点东西但不提交',
        workspaceMode: 'branch',
      });
      // 前提校准：副本真建成了（否则测的是 inherit 早退，不是护栏）
      expect(member.workspaceMode).toBe('branch');
      expect(fs.existsSync(path.join(member.workspacePath, 'README.md'))).toBe(true);

      fs.writeFileSync(path.join(member.workspacePath, 'precious.txt'), 'must survive\n', 'utf8');

      const outcome = h.service.killMember({ teamId: h.teamId, memberId: member.id });

      // 真入口的返回值：killed 成立，但副本没被清
      expect(outcome.killed).toBe(true);
      expect(outcome.releasedWorkspace).toBeNull();
      // 磁盘事实：目录还在、内容一字未改
      expect(fs.existsSync(member.workspacePath)).toBe(true);
      expect(readText(path.join(member.workspacePath, 'precious.txt'))).toBe('must survive\n');
      // 成员状态确实终止了（护栏不该把 kill 本身也拦掉）
      expect(h.storage.getTeamMember(member.id)!.state).toBe('killed');
    } finally {
      h.cleanup();
    }
  });

  test('干净副本经 killMember：照常清理，releasedWorkspace 有路径且目录最终消失', async () => {
    const h = killSetup();
    try {
      const member = await h.service.addMember({
        teamId: h.teamId,
        name: 'clean-one',
        brief: '什么都不改',
        workspaceMode: 'branch',
      });
      expect(member.workspaceMode).toBe('branch');

      const outcome = h.service.killMember({ teamId: h.teamId, memberId: member.id });
      expect(outcome.killed).toBe(true);
      expect(outcome.releasedWorkspace).toBe(member.workspacePath);
      // 删除在后台：等它落地（有上限，不挂死）
      const deadline = Date.now() + 15_000;
      while (fs.existsSync(member.workspacePath) && Date.now() < deadline) {
        await new Promise<void>((resolve) => setTimeout(resolve, 50));
      }
      expect(fs.existsSync(member.workspacePath)).toBe(false);
      // 主副本不受影响
      expect(readText(path.join(h.main, 'README.md'))).toBe('base\n');
    } finally {
      h.cleanup();
    }
  });

  test('inherit 成员经 killMember：不碰任何目录（协调工作区必须完好）', async () => {
    const h = killSetup();
    try {
      const member = await h.service.addMember({
        teamId: h.teamId,
        name: 'plain-one',
        brief: '共用工作区',
      });
      expect(member.workspaceMode).toBe('inherit');
      fs.writeFileSync(path.join(h.main, 'user-file.txt'), 'keep\n', 'utf8');

      const outcome = h.service.killMember({ teamId: h.teamId, memberId: member.id });
      expect(outcome.killed).toBe(true);
      expect(outcome.releasedWorkspace).toBeNull();
      // 协调工作区一个字节都不能少
      expect(readText(path.join(h.main, 'user-file.txt'))).toBe('keep\n');
      expect(readText(path.join(h.main, 'README.md'))).toBe('base\n');
    } finally {
      h.cleanup();
    }
  });
});

/**
 * U4-A 条件兜底（按 #249/#251 改判后的口径）。
 *
 * 背景更正：先前「worktree 不继承主仓身份」的推理是**错的**——linked worktree 的 config 走
 * commondir，主仓 local 与用户 global 的 `user.*` 天然可见（e2e #245 / verifier #250 实测）。
 * 所以本组最重要的断言是**「有继承身份就一个字都不写」**：无条件覆盖会把用户真实署名
 * 改成占位身份，那是负向改动。只有两级都缺身份的新装机器才兜底。
 *
 * 另一条硬边界：share 是 linked worktree，写 config 会改**主仓**（三条路都实测过），
 * 因此 share 一律不写，只如实告知限制。
 *
 * **为什么要注入带隔离 env 的 GitRunner**：`systemGitRunner` 用真实 `process.env`，
 * 会读到本机全局身份，于是「无身份机器」这一支根本构造不出来——
 * 探测恒返回「有身份」，兜底分支永远走不到。这里通过既有 `git` 端口注入隔离环境，
 * 不改产品代码去迁就测试（端口本就是为了可替换而存在）。
 */
describe('U4-A：副本提交身份条件兜底（有继承就不覆盖，缺才兜底，绝不动主仓）', () => {
  /** 隔离用的空全局 config 路径（与 isolateGlobal 同一口径，按名读回做「全局一字未改」断言）。 */
  function globalConfigPath(root: string): string {
    return path.join(root, 'empty-global');
  }

  /**
   * 隔离 global/system config，构造「机器无任何全局身份」的最坏情况。
   * 返回宽类型：下游要把它与 `GIT_AUTHOR_*` 等合并成完整子进程环境。
   */
  function isolateGlobal(root: string): Record<string, string> {
    const g = path.join(root, 'empty-global');
    const s = path.join(root, 'empty-system');
    fs.writeFileSync(g, '', 'utf8');
    fs.writeFileSync(s, '', 'utf8');
    return { GIT_CONFIG_GLOBAL: g, GIT_CONFIG_SYSTEM: s };
  }

  /** 带隔离 env 的真 git runner：让 manager 内部的探测/写入也看不到本机全局身份。 */
  function isolatedRunner(env: Record<string, string>): GitRunner {
    return {
      async run(args, cwd, callEnv) {
        try {
          const stdout = execFileSync('git', args, {
            cwd,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
            // 单次调用的 env 覆盖在隔离环境之上（合并者身份兜底走这条）
            env: { ...process.env, ...env, ...(callEnv ?? {}) },
            timeout: 60_000,
          });
          return { ok: true, code: 0, stdout, stderr: '' };
        } catch (err) {
          const e = err as { status?: number; stdout?: string; stderr?: string; message?: string };
          return {
            ok: false,
            code: typeof e.status === 'number' ? e.status : -1,
            stdout: e.stdout ?? '',
            stderr: e.stderr ?? e.message ?? 'git failed',
          };
        }
      },
    };
  }

  /** 用隔离 runner 建 manager（其余选项与生产一致）。 */
  function isolatedMgr(sb: ReturnType<typeof sandbox>, env: Record<string, string>) {
    return createTeamWorkspaceManager({
      dataDir: sb.dataDir,
      dbPath: path.join(sb.dataDir, 'jiushililu.db'),
      rootDir: sb.wsRoot,
      git: isolatedRunner(env),
    });
  }

  function gitEnv(cwd: string, args: string[], env: Record<string, string>): string {
    return execFileSync('git', ['-c', 'core.longpaths=true', ...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...env },
      timeout: 60_000,
    });
  }

  function tryGitEnv(cwd: string, args: string[], env: Record<string, string>): { ok: boolean; out: string } {
    try {
      return { ok: true, out: gitEnv(cwd, args, env) };
    } catch (err) {
      const e = err as { stdout?: string; stderr?: string; message?: string };
      return { ok: false, out: `${e.stdout ?? ''}${e.stderr ?? e.message ?? ''}` };
    }
  }

  /**
   * share（linked worktree）的身份继承：config 走 commondir，主仓 local 天然可见。
   * branch（clone --local）另测——实测它**不继承**主仓 local 身份，见下一例。
   */
  test('share 有继承身份（主仓 local）→ 完全不配：作者仍是用户真实署名，不是占位身份', async () => {
    const sb = sandbox();
    try {
      // initRepo 已给主仓配了 user.name='Merge P1' / user.email='merge-p1@example.com'
      const main = initRepo(sb.workspaceDir);
      const env = isolateGlobal(sb.root); // 全局为空，身份只来自主仓 local
      const cfgBefore = gitEnv(main, ['config', '--local', '--list'], env);

      const m = isolatedMgr(sb, env);
      const member = await m.provision({
        teamId: 'u4_inherit_share',
        memberName: 'alpha',
        teamTitle: 'M4 团队',
        requestedMode: 'share',
        coordinatorWorkspaceRoot: main,
      });
      expect(member.mode).toBe('share');
      // 有继承身份时不该出现任何「已设置身份 / 没有身份」的提示
      expect(member.notice ?? '').not.toMatch(/提交身份/);

      fs.writeFileSync(path.join(member.workspacePath, 'share.txt'), 'x\n', 'utf8');
      gitEnv(member.workspacePath, ['add', '-A'], env);
      expect(tryGitEnv(member.workspacePath, ['commit', '-m', 'work'], env).ok).toBe(true);
      // ★ 关键：署名必须是用户的，不能被占位身份顶掉
      expect(gitEnv(member.workspacePath, ['log', '-1', '--format=%an'], env).trim()).toBe('Merge P1');
      expect(gitEnv(member.workspacePath, ['log', '-1', '--format=%ae'], env).trim()).toBe('merge-p1@example.com');
      // 主仓 config 一字未动
      expect(gitEnv(main, ['config', '--local', '--list'], env)).toBe(cfgBefore);
    } finally {
      sb.cleanup();
    }
  });

  /**
   * 实测事实（git 2.54.0.windows.1）：`clone --local --no-hardlinks` **不复制**主仓 local 的
   * `user.*`（克隆 config 里只有 core/remote/branch 段）。所以「主仓 local 有、全局没有」时，
   * branch 副本探测不到身份 —— 兜底是**正确行为**，不是覆盖用户署名。
   *
   * 这一例把该边界钉住：兜底必须如实告知，且主仓那份真实身份一字不动（用户自己的提交不受影响）。
   */
  test('branch 不继承主仓 local 身份（clone 实测）→ 兜底并如实告知，主仓身份零改动', async () => {
    const sb = sandbox();
    try {
      const main = initRepo(sb.workspaceDir);
      const env = isolateGlobal(sb.root);
      const cfgBefore = gitEnv(main, ['config', '--local', '--list'], env);

      const m = isolatedMgr(sb, env);
      const member = await m.provision({
        teamId: 'u4_inherit_branch',
        memberName: 'alpha',
        teamTitle: 'M4 团队',
        requestedMode: 'branch',
        coordinatorWorkspaceRoot: main,
      });
      expect(member.mode).toBe('branch');
      /**
       * 前提校准：克隆的 config 里**没有**主仓那份 user.name（`clone --local` 不复制身份）。
       * 校准必须先证明「探测确实读不到」，否则这一例测的就不是这个边界。
       */
      expect(gitEnv(member.workspacePath, ['config', '--local', '--list'], env)).not.toMatch(/user\.name=Merge P1/);
      expect(member.notice).toContain('提交身份');
      expect(member.notice).toContain('未改动你的主仓与全局配置');

      fs.writeFileSync(path.join(member.workspacePath, 'branch.txt'), 'x\n', 'utf8');
      gitEnv(member.workspacePath, ['add', '-A'], env);
      expect(tryGitEnv(member.workspacePath, ['commit', '-m', 'work'], env).ok).toBe(true);
      expect(gitEnv(member.workspacePath, ['log', '-1', '--format=%ae'], env).trim()).toBe(
        'u4_inherit_branch+alpha@team.local',
      );
      // ★ 主仓那份真实身份逐字不变
      expect(gitEnv(main, ['config', '--local', '--list'], env)).toBe(cfgBefore);
      expect(fs.readFileSync(globalConfigPath(sb.root), 'utf8')).toBe('');
    } finally {
      sb.cleanup();
    }
  });

  /**
   * 「已有身份就绝不覆盖」的另一半：身份来自**用户全局**配置。
   * 两种模式都必须探测到并沿用，作者=用户真实署名，占位邮箱一个都不许出现。
   */
  test('全局有身份（用户真实署名）→ share/branch 都不配，作者是用户本人', async () => {
    const sb = sandbox();
    try {
      const main = initRepo(sb.workspaceDir);
      // 主仓 local 身份清掉，只留全局 —— 逼探测走 global 这一级
      const setup = isolateGlobal(sb.root);
      gitEnv(main, ['config', '--local', '--unset', 'user.name'], setup);
      gitEnv(main, ['config', '--local', '--unset', 'user.email'], setup);
      const env = {
        ...setup,
        GIT_CONFIG_COUNT: '2',
        GIT_CONFIG_KEY_0: 'user.name',
        GIT_CONFIG_VALUE_0: 'ExampleDev',
        GIT_CONFIG_KEY_1: 'user.email',
        GIT_CONFIG_VALUE_1: 'example-dev@users.noreply.github.com',
      };
      const cfgBefore = gitEnv(main, ['config', '--local', '--list'], env);

      const m = isolatedMgr(sb, env);
      for (const mode of ['share', 'branch'] as const) {
        const member = await m.provision({
          teamId: `u4_global_${mode}`,
          memberName: 'alpha',
          teamTitle: 'M4 团队',
          requestedMode: mode,
          coordinatorWorkspaceRoot: main,
        });
        expect(member.mode).toBe(mode);
        expect(member.notice ?? '').not.toMatch(/提交身份/);

        fs.writeFileSync(path.join(member.workspacePath, `${mode}.txt`), 'x\n', 'utf8');
        gitEnv(member.workspacePath, ['add', '-A'], env);
        expect(tryGitEnv(member.workspacePath, ['commit', '-m', 'work'], env).ok).toBe(true);
        // ★ 用户真实署名不许被占位身份顶掉
        expect(gitEnv(member.workspacePath, ['log', '-1', '--format=%an'], env).trim()).toBe('ExampleDev');
        const email = gitEnv(member.workspacePath, ['log', '-1', '--format=%ae'], env).trim();
        expect(email).toBe('example-dev@users.noreply.github.com');
        expect(email).not.toContain('@team.local');
      }
      expect(gitEnv(main, ['config', '--local', '--list'], env)).toBe(cfgBefore);
      expect(fs.readFileSync(globalConfigPath(sb.root), 'utf8')).toBe('');
    } finally {
      sb.cleanup();
    }
  });

  test('两级都无身份 + branch → 兜底生效：可 commit、作者=成员名、主仓与全局不变', async () => {
    const sb = sandbox();
    try {
      const main = initRepo(sb.workspaceDir);
      const env = isolateGlobal(sb.root);
      // 把主仓 local 身份也清掉，构造「新装 git + 仓库也没配」的真实最坏情况
      gitEnv(main, ['config', '--local', '--unset', 'user.name'], env);
      gitEnv(main, ['config', '--local', '--unset', 'user.email'], env);
      const cfgBefore = gitEnv(main, ['config', '--local', '--list'], env);

      // 前提校准：这种环境下普通仓真的提交不了（否则测的不是兜底场景）
      const probe = path.join(sb.root, 'no-id');
      fs.mkdirSync(probe, { recursive: true });
      gitEnv(probe, ['init', '-b', 'main'], env);
      fs.writeFileSync(path.join(probe, 'x.txt'), 'x\n', 'utf8');
      gitEnv(probe, ['add', '-A'], env);
      const noId = tryGitEnv(probe, ['commit', '-m', 'x'], env);
      expect(noId.ok).toBe(false);
      expect(noId.out).toMatch(/Author identity unknown|user\.name|user\.email/i);

      const m = isolatedMgr(sb, env);
      const member = await m.provision({
        teamId: 'u4_fallback',
        memberName: 'beta',
        teamTitle: '兜底队',
        requestedMode: 'branch',
        coordinatorWorkspaceRoot: main,
      });
      // 兜底必须如实告知（不能静默改身份）
      expect(member.notice).toContain('提交身份');
      expect(member.notice).toContain('未改动你的主仓与全局配置');

      fs.writeFileSync(path.join(member.workspacePath, 'work.txt'), 'done\n', 'utf8');
      gitEnv(member.workspacePath, ['add', '-A'], env);
      expect(tryGitEnv(member.workspacePath, ['commit', '-m', 'beta work'], env).ok).toBe(true);
      expect(gitEnv(member.workspacePath, ['log', '-1', '--format=%an'], env).trim()).toContain('beta');
      expect(gitEnv(member.workspacePath, ['log', '-1', '--format=%ae'], env).trim()).toBe(
        'u4_fallback+beta@team.local',
      );

      // ★ 主仓 config 逐字不变；全局仍为空
      expect(gitEnv(main, ['config', '--local', '--list'], env)).toBe(cfgBefore);
      expect(fs.readFileSync(globalConfigPath(sb.root), 'utf8')).toBe('');
    } finally {
      sb.cleanup();
    }
  });

  test('两级都无身份 + share → 不写任何 config（写了会改主仓），如实告知限制与替代', async () => {
    const sb = sandbox();
    try {
      const main = initRepo(sb.workspaceDir);
      const env = isolateGlobal(sb.root);
      gitEnv(main, ['config', '--local', '--unset', 'user.name'], env);
      gitEnv(main, ['config', '--local', '--unset', 'user.email'], env);
      const cfgBefore = gitEnv(main, ['config', '--local', '--list'], env);
      const globalBefore = fs.readFileSync(globalConfigPath(sb.root), 'utf8');

      const m = isolatedMgr(sb, env);
      const member = await m.provision({
        teamId: 'u4_share_noid',
        memberName: 'gamma',
        requestedMode: 'share',
        coordinatorWorkspaceRoot: main,
      });
      expect(member.mode).toBe('share');

      // ★ 三方断言：主仓整份 config + 全局 config + 不许偷开 worktreeConfig extension
      expect(gitEnv(main, ['config', '--local', '--list'], env)).toBe(cfgBefore);
      expect(fs.readFileSync(globalConfigPath(sb.root), 'utf8')).toBe(globalBefore);
      expect(gitEnv(main, ['config', '--local', '--list'], env)).not.toMatch(/extensions\.worktreeconfig/i);

      // 如实告知：说明为什么没配 + 给出可行动替代
      expect(member.notice).toContain('共用 git 配置');
      expect(member.notice).toMatch(/branch/);
      expect(member.notice).toMatch(/会失败/);
    } finally {
      sb.cleanup();
    }
  });

  /**
   * 兜底身份不能只兜成员那一半：**合并动作本身要在主仓造一条合并提交**，
   * 主仓没身份时 git 直接报 `Committer identity unknown`（实测），成员的活就永远合不回来。
   *
   * 口径：主仓有身份 → 用它（合并提交是用户的动作，署用户的名）；
   * 主仓也没身份 → 用「应用代合并」占位身份走**单次命令的环境变量**，
   * 一个字都不写主仓 config（绝不污染用户仓库），并在结论里如实说明。
   */
  test('兜底后能一路合并回主仓：主仓无身份也能合，且不写主仓 config', async () => {
    const sb = sandbox();
    try {
      const main = initRepo(sb.workspaceDir);
      const env = isolateGlobal(sb.root);
      gitEnv(main, ['config', '--local', '--unset', 'user.name'], env);
      gitEnv(main, ['config', '--local', '--unset', 'user.email'], env);
      const cfgBefore = gitEnv(main, ['config', '--local', '--list'], env);

      const m = isolatedMgr(sb, env);
      const member = await m.provision({
        teamId: 'u4_flow',
        memberName: 'delta',
        requestedMode: 'branch',
        coordinatorWorkspaceRoot: main,
      });
      fs.writeFileSync(path.join(member.workspacePath, 'flow.txt'), 'flow\n', 'utf8');
      gitEnv(member.workspacePath, ['add', '-A'], env);
      expect(tryGitEnv(member.workspacePath, ['commit', '-m', 'delta work'], env).ok).toBe(true);

      // 前提校准：先真取回分支，再证明主仓自己 merge 会因缺身份失败（否则测的不是兜底场景）
      gitEnv(main, ['fetch', member.workspacePath, member.branch!], env);
      const raw = tryGitEnv(main, ['merge', '--no-ff', '--no-edit', 'FETCH_HEAD'], env);
      expect(raw.ok).toBe(false);
      expect(raw.out).toMatch(/Committer identity unknown|Please tell me who you are/i);

      const headBefore = headOf(main);
      const merged = await m.mergeBranch({
        teamId: 'u4_flow',
        memberName: 'delta',
        workspaceMode: 'branch',
        memberWorkspacePath: member.workspacePath,
        mainWorkspaceRoot: main,
      });
      expect(merged.message).toContain('提交身份');
      expect(merged.merged).toBe(true);
      expect(readText(path.join(main, 'flow.txt'))).toBe('flow\n');
      expect(headOf(main)).not.toBe(headBefore);
      // ★ 主仓 config 逐字不变、全局仍为空：兜底只走单次命令的 env
      expect(gitEnv(main, ['config', '--local', '--list'], env)).toBe(cfgBefore);
      expect(fs.readFileSync(globalConfigPath(sb.root), 'utf8')).toBe('');
      // 合并提交的作者不是伪造的用户身份，而是明说「应用代合并」
      expect(gitEnv(main, ['log', '-1', '--format=%ae'], env).trim()).toContain('@team.local');
    } finally {
      sb.cleanup();
    }
  });

  /** 反向：主仓**有**身份时不许用占位身份顶掉——合并提交必须署用户的名。 */
  test('主仓有身份 → 合并提交署用户名，不出现占位身份、不额外提示', async () => {
    const sb = sandbox();
    try {
      const main = initRepo(sb.workspaceDir);
      const env = isolateGlobal(sb.root);
      const m = isolatedMgr(sb, env);
      const member = await m.provision({
        teamId: 'u4_mainid',
        memberName: 'eta',
        requestedMode: 'branch',
        coordinatorWorkspaceRoot: main,
      });
      fs.writeFileSync(path.join(member.workspacePath, 'id.txt'), 'id\n', 'utf8');
      gitEnv(member.workspacePath, ['add', '-A'], env);
      expect(tryGitEnv(member.workspacePath, ['commit', '-m', 'eta work'], env).ok).toBe(true);

      const merged = await m.mergeBranch({
        teamId: 'u4_mainid',
        memberName: 'eta',
        workspaceMode: 'branch',
        memberWorkspacePath: member.workspacePath,
        mainWorkspaceRoot: main,
      });
      expect(merged.merged).toBe(true);
      expect(merged.message).not.toContain('提交身份');
      expect(gitEnv(main, ['log', '-1', '--format=%an'], env).trim()).toBe('Merge P1');
      expect(gitEnv(main, ['log', '-1', '--format=%ae'], env).trim()).toBe('merge-p1@example.com');
    } finally {
      sb.cleanup();
    }
  });

  test('provision 后副本必须干净：不留会被 git add -A 带进提交的身份文件', async () => {
    const sb = sandbox();
    try {
      const main = initRepo(sb.workspaceDir);
      const m = mgr(sb);
      for (const mode of ['share', 'branch'] as const) {
        const member = await m.provision({
          teamId: `u4_clean_${mode}`,
          memberName: 'eps',
          requestedMode: mode,
          coordinatorWorkspaceRoot: main,
        });
        expect(git(member.workspacePath, ['status', '--porcelain']).trim()).toBe('');
      }
    } finally {
      sb.cleanup();
    }
  });

  test('memberIdentityEnv：四个变量齐全，能在无身份机器上提交且不写任何 config', async () => {
    const sb = sandbox();
    try {
      const main = initRepo(sb.workspaceDir);
      const env = isolateGlobal(sb.root);
      gitEnv(main, ['config', '--local', '--unset', 'user.name'], env);
      gitEnv(main, ['config', '--local', '--unset', 'user.email'], env);
      const cfgBefore = gitEnv(main, ['config', '--local', '--list'], env);

      const m = isolatedMgr(sb, env);
      const input = {
        teamId: 'u4_env',
        memberName: 'zeta',
        teamTitle: 'env 队',
        requestedMode: 'share' as const,
        coordinatorWorkspaceRoot: main,
      };
      const member = await m.provision(input);
      const idEnv = { ...env, ...m.memberIdentityEnv(input) };
      expect(idEnv.GIT_AUTHOR_NAME).toContain('zeta');
      expect(idEnv.GIT_AUTHOR_EMAIL).toBe('u4_env+zeta@team.local');
      expect(idEnv.GIT_COMMITTER_NAME).toBe(idEnv.GIT_AUTHOR_NAME);
      expect(idEnv.GIT_COMMITTER_EMAIL).toBe(idEnv.GIT_AUTHOR_EMAIL);

      fs.writeFileSync(path.join(member.workspacePath, 'env.txt'), 'env\n', 'utf8');
      gitEnv(member.workspacePath, ['add', '-A'], idEnv);
      expect(tryGitEnv(member.workspacePath, ['commit', '-m', 'env work'], idEnv).ok).toBe(true);
      expect(gitEnv(member.workspacePath, ['log', '-1', '--format=%an'], idEnv).trim()).toContain('zeta');
      // env 注入不写 config：主仓仍一字未动
      expect(gitEnv(main, ['config', '--local', '--list'], env)).toBe(cfgBefore);
    } finally {
      sb.cleanup();
    }
  });
});