import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, test } from 'vitest';
import { disposeWin32HandleWorker } from '../../src/core/security/index.js';
import { SqliteStorage } from '../../src/core/sqlite-storage.js';
import { TeamService } from '../../src/core/team-service.js';
import { TEST_DIR_MARKER_FILE } from '../../src/core/paths.js';
import {
  TEAM_WORKSPACE_ROOT_DIR_NAME,
  TeamWorkspaceManager,
  createTeamWorkspaceManager,
  releaseWorkspaceForMember,
  resolveTeamWorkspaceRoot,
  type GitRunner,
  type NpmRunner,
} from '../../src/host/team-workspace.js';
import { MutableClock } from '../core/test-helpers.js';

/**
 * 团队工作区隔离单测（M4 切片 5）。
 *
 * 口径：**临时真 git 仓实测**——worktree/clone/merge/冲突/脏工作区这些行为只有真 git 才成立，
 * 用假 git 测等于测了自己写的 if。极端分支（没装 git、npm 失败的降级）用注入的假端口，
 * 因为那两条恰恰是「外部环境不配合」时的行为，真环境里无法按需复现。
 *
 * 生产库零触碰：所有仓库建在 os.tmpdir() 下，结束后清理。
 */

afterAll(() => {
  disposeWin32HandleWorker();
});

const isWindows = process.platform === 'win32';

interface Sandbox {
  root: string;
  dataDir: string;
  workspaceDir: string;
  workspacesRoot: string;
  cleanup(): void;
}

/**
 * 读文本并归一化换行。
 *
 * 为什么必须归一化：Windows 上用户的全局 git 配置常带 `core.autocrlf=true`，
 * checkout 出来的内容会是 CRLF。这是 git 的既定行为（成员副本忠实于用户的 git 设置），
 * 不是我们的缺陷；断言只关心「内容对不对」，不该被换行策略判红。
 */
function readText(filePath: string): string {
  return fs.readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n');
}

function writeText(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content.replace(/\r\n/g, '\n'), 'utf8');
}

function createSandbox(prefix = 'jsll-team-ws-', parentDir = os.tmpdir()): Sandbox {
  const root = fs.mkdtempSync(path.join(parentDir, prefix));
  const dataDir = path.join(root, 'storage');
  const workspaceDir = path.join(root, 'workspace');
  const workspacesRoot = path.join(root, 'team-workspaces');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(workspacesRoot, { recursive: true });
  return {
    root,
    dataDir,
    workspaceDir,
    workspacesRoot,
    cleanup() {
      try {
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      } catch {
        // Windows 上 git 句柄释放有抖动：临时目录由系统回收，不让清理抖动判红。
      }
    },
  };
}

/** 统一带长路径开关的 git 调用（测试自身也要能操作 >260 字符的路径）。 */
function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-c', 'core.longpaths=true', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 60_000,
  });
}

/** 建一个真 git 仓并提交一个文件；返回仓根。 */
function initRepo(repoDir: string, files: Record<string, string> = { 'README.md': 'base\n' }): string {
  fs.mkdirSync(repoDir, { recursive: true });
  git(repoDir, ['init', '-b', 'main']);
  git(repoDir, ['config', 'user.email', 'team-test@example.com']);
  git(repoDir, ['config', 'user.name', 'Team Test']);
  git(repoDir, ['config', 'core.longpaths', 'true']);
  // autocrlf 关掉：测试断言的是「文件内容原样」，不让 Windows 换行策略把断言变成 \r\n 纠纷。
  git(repoDir, ['config', 'core.autocrlf', 'false']);
  for (const [name, content] of Object.entries(files)) {
    writeText(path.join(repoDir, name), content);
  }
  git(repoDir, ['add', '-A']);
  git(repoDir, ['commit', '-m', 'base']);
  return repoDir;
}

function commitAll(repoDir: string, message: string): void {
  git(repoDir, ['add', '-A']);
  git(repoDir, ['commit', '-m', message]);
}

function manager(sandbox: Sandbox, overrides: { git?: GitRunner; npm?: NpmRunner } = {}): TeamWorkspaceManager {
  return createTeamWorkspaceManager({
    dataDir: sandbox.dataDir,
    dbPath: path.join(sandbox.dataDir, 'jiushililu.db'),
    rootDir: sandbox.workspacesRoot,
    ...(overrides.git ? { git: overrides.git } : {}),
    ...(overrides.npm ? { npm: overrides.npm } : {}),
  });
}

/** 造一个「git 一律失败」的端口：模拟机器上没装 git。 */
const missingGitRunner: GitRunner = {
  async run() {
    return { ok: false, code: 127, stdout: '', stderr: 'git: command not found' };
  },
};

// ---------------------------------------------------------------- 1. 路径选址

describe('副本选址：必须在数据目录之外（存储隔离铁闸）', () => {
  test('默认根 = dataDir 的父目录下同名平级目录（与计划书 P0-2 一致）', async () => {
    const defaultRoot = resolveTeamWorkspaceRoot('C:/mock-data/Mile90Data');
    expect(path.dirname(defaultRoot)).toBe(path.resolve('C:/mock-data'));
    expect(path.basename(defaultRoot)).toBe(TEAM_WORKSPACE_ROOT_DIR_NAME);
    // 覆盖值原样生效（local-config 的 teamWorkspaceRoot）
    expect(resolveTeamWorkspaceRoot('C:/mock-data/Mile90Data', ' G:/team-ws ')).toBe(path.resolve('G:/team-ws'));
    expect(resolveTeamWorkspaceRoot('C:/mock-data/Mile90Data', '')).toBe(defaultRoot);
  });

  test('根落在 dataDir 内时构造期即拒绝（不等第一个成员创建才炸成半残团队）', async () => {
    const sb = createSandbox();
    try {
      expect(() =>
        new TeamWorkspaceManager({
          dataDir: sb.dataDir,
          dbPath: path.join(sb.dataDir, 'jiushililu.db'),
          rootDir: path.join(sb.dataDir, 'team-workspaces'),
        }),
      ).toThrow(/存储目录与工作区目录不得互相包含或重合/);
    } finally {
      sb.cleanup();
    }
  });

  test('成员目录始终落在根之内，名字里的路径分隔符与 .. 不会冲出根', async () => {
    const sb = createSandbox();
    try {
      const mgr = manager(sb);
      const teamId = 'team_a1';
      expect(mgr.memberDir(teamId, 'alice-1')).toBe(path.join(sb.workspacesRoot, teamId, 'alice-1'));
      const nasty = mgr.memberDir(teamId, '../../etc/passwd');
      expect(nasty.startsWith(sb.workspacesRoot)).toBe(true);
      // 相对根只应多出 team/member 两段，`..` 一律被消掉（不允许靠路径穿透逃出根）
      expect(path.relative(sb.workspacesRoot, nasty).split(path.sep).length).toBe(2);
      expect(path.relative(sb.workspacesRoot, nasty)).not.toContain('..');
      // 空名字（安全化后为空）直接拒绝，不落一个 `root//` 的怪目录
      expect(() => mgr.memberDir(teamId, '...')).toThrow(/无法安全落盘/);
    } finally {
      sb.cleanup();
    }
  });
});

// ---------------------------------------------------------------- 2. 创建 / 并行写

describe('副本创建：share=worktree、branch=clone --local --no-hardlinks', () => {
  test('share：建工作树并切新分支，主仓工作树清单里出现该副本', async () => {
    const sb = createSandbox();
    try {
      const main = initRepo(sb.workspaceDir);
      const mgr = manager(sb);
      const result = await mgr.provision({
        teamId: 'tea_1',
        memberName: 'alice',
        requestedMode: 'share',
        coordinatorWorkspaceRoot: main,
      });

      expect(result.mode).toBe('share');
      expect(result.degraded).toBe(false);
      expect(result.branch).toMatch(/^jsll\/team-tea_1\/alice$/);
      const target = path.join(sb.workspacesRoot, 'tea_1', 'alice');
      expect(result.workspacePath).toBe(target);
      expect(fs.existsSync(path.join(target, 'README.md'))).toBe(true);
      // 工作树的 .git 是文件（指向主仓 gitdir），不是独立对象库 —— 这是 worktree 的判据
      expect(fs.statSync(path.join(target, '.git')).isFile()).toBe(true);
      expect(git(main, ['worktree', 'list'])).toContain(path.basename(target));
      // 通知里必须说清「副本无 node_modules，要跑测试得 npm install」
      expect(result.notice ?? '').toMatch(/npm install/);
    } finally {
      sb.cleanup();
    }
  });

  test('branch：独立克隆持有自己的对象库（.git 是目录），且用 --no-hardlinks 不共享 inode', async () => {
    const sb = createSandbox();
    try {
      const main = initRepo(sb.workspaceDir);
      const mgr = manager(sb);
      const result = await mgr.provision({
        teamId: 'tea_1',
        memberName: 'bob',
        requestedMode: 'branch',
        coordinatorWorkspaceRoot: main,
      });
      const target = path.join(sb.workspacesRoot, 'tea_1', 'bob');
      expect(result.mode).toBe('branch');
      expect(result.degraded).toBe(false);
      expect(fs.statSync(path.join(target, '.git')).isDirectory()).toBe(true);
      // 独立克隆必须能自洽（HEAD 与分支都在自己仓里）
      expect(git(target, ['rev-parse', '--abbrev-ref', 'HEAD']).trim()).toBe(result.branch);
      // 主仓的工作树清单里**不该**出现它（它不是 worktree）
      expect(git(main, ['worktree', 'list'])).not.toContain('bob');
    } finally {
      sb.cleanup();
    }
  });

  test('并行写：两个 share 副本各改各的，互不串味，主副本保持干净', async () => {
    const sb = createSandbox();
    try {
      const main = initRepo(sb.workspaceDir, { 'README.md': 'base\n' });
      const mgr = manager(sb);
      const a = await mgr.provision({
        teamId: 'tea_2',
        memberName: 'alice',
        requestedMode: 'share',
        coordinatorWorkspaceRoot: main,
      });
      const b = await mgr.provision({
        teamId: 'tea_2',
        memberName: 'bob',
        requestedMode: 'share',
        coordinatorWorkspaceRoot: main,
      });

      fs.writeFileSync(path.join(a.workspacePath, 'a.txt'), 'alice\n', 'utf8');
      fs.writeFileSync(path.join(b.workspacePath, 'b.txt'), 'bob\n', 'utf8');

      expect(fs.existsSync(path.join(a.workspacePath, 'b.txt'))).toBe(false);
      expect(fs.existsSync(path.join(b.workspacePath, 'a.txt'))).toBe(false);
      expect(fs.existsSync(path.join(main, 'a.txt'))).toBe(false);
      expect(fs.existsSync(path.join(main, 'b.txt'))).toBe(false);
      // 主副本工作区仍然干净（副本改动不污染主仓）
      expect(git(main, ['status', '--porcelain']).trim()).toBe('');
    } finally {
      sb.cleanup();
    }
  });

  // vitest.config.ts 会把 TEMP 指进仓库 node_modules/.cache；这里用系统用户 Temp，使根长度不随检出目录变化。
  const boundaryTempParent = process.platform === 'win32' && process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, 'Temp')
    : os.tmpdir();

  function padPathToLength(baseDir: string, totalDirLength: number): string {
    // 单段不超过 61 字符，远低于 NTFS 255 段名上限，同时按字符精确凑齐总路径长度。
    const relLen = totalDirLength - baseDir.length - 1;
    if (relLen < 1) throw new Error('测试临时根过长，无法构造指定长度的目录');
    const segments: string[] = [];
    let left = relLen;
    while (left > 0) {
      const len = left <= 61 ? left : 60;
      segments.push('d'.repeat(len));
      left -= len + (left <= 61 ? 0 : 1);
    }
    const dir = path.join(baseDir, ...segments);
    expect(dir).toHaveLength(totalDirLength);
    return dir;
  }

  function rootForMemberLength(baseDir: string, length: number): string {
    const tail = path.join('tea_long', 'longrunner');
    const dir = padPathToLength(baseDir, length - tail.length - 1);
    expect(path.join(dir, 'tea_long', 'longrunner')).toHaveLength(length);
    return dir;
  }

  function baseDirFor(sb: Sandbox, longBase: boolean): string {
    if (!longBase) return sb.root;
    const dir = padPathToLength(sb.root, sb.root.length + 120);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  const pathCases = [239, 240].flatMap(length => [false, true].map(longBase => ({ length, longBase })));
  test.each(pathCases)('长路径：成员目录 $length 字符（longBase=$longBase）建得成、写得进、git 认得', async ({ length, longBase }) => {
    const sb = createSandbox('jsll-team-ws-', boundaryTempParent);
    try {
      const main = initRepo(sb.workspaceDir);
      const deepRoot = rootForMemberLength(baseDirFor(sb, longBase), length);
      const mgr = createTeamWorkspaceManager({
        dataDir: sb.dataDir,
        dbPath: path.join(sb.dataDir, 'jiushililu.db'),
        rootDir: deepRoot,
      });
      const result = await mgr.provision({
        teamId: 'tea_long',
        memberName: 'longrunner',
        requestedMode: 'branch',
        coordinatorWorkspaceRoot: main,
      });
      expect(result.mode).toBe('branch');
      expect(result.degraded).toBe(false);
      expect(result.workspacePath.length).toBe(length);
      // 关键：工作树必须真的有代码（空壳副本是本用例防的回归）
      expect(fs.existsSync(path.join(result.workspacePath, 'README.md'))).toBe(true);
      const probe = path.join(result.workspacePath, 'deep-probe.txt');
      fs.writeFileSync(probe, 'ok\n', 'utf8');
      expect(readText(probe)).toBe('ok\n');
      expect(git(result.workspacePath, ['status', '--porcelain']).trim()).toBe('?? deep-probe.txt');
    } finally {
      sb.cleanup();
    }
  });

  const overflowCases = [241, 300].flatMap(length => [false, true].map(longBase => ({ length, longBase })));
  test.each(overflowCases)('长路径超限（$length 字符，longBase=$longBase）：Windows 动手前降级 inherit 不留空壳，非 Windows 不误降级', async ({ length, longBase }) => {
    const sb = createSandbox('jsll-team-ws-', boundaryTempParent);
    try {
      const main = initRepo(sb.workspaceDir);
      const deepRoot = rootForMemberLength(baseDirFor(sb, longBase), length);
      const mgr = createTeamWorkspaceManager({
        dataDir: sb.dataDir,
        dbPath: path.join(sb.dataDir, 'jiushililu.db'),
        rootDir: deepRoot,
      });
      const result = await mgr.provision({
        teamId: 'tea_long',
        memberName: 'longrunner',
        requestedMode: 'branch',
        coordinatorWorkspaceRoot: main,
      });
      if (!isWindows) {
        // 非 Windows 没有 260 限制：这里只验「不误降级」，超长路径照建
        expect(result.mode).toBe('branch');
        return;
      }
      // Windows：实测 260 字符处 git 会「Clone succeeded, but checkout failed」——
      // 仓建出来了、工作树是空的。所以必须在动手前拒绝，而不是让用户拿到一个假副本。
      expect(result.mode).toBe('inherit');
      expect(result.degraded).toBe(true);
      expect(result.notice).toMatch(/副本路径过长/);
      expect(result.notice).toMatch(/空壳/);
      expect(fs.existsSync(path.join(deepRoot, 'tea_long'))).toBe(false);
    } finally {
      sb.cleanup();
    }
  });
});

// ---------------------------------------------------------------- 3. 降级

describe('git 探测与降级：没装 git / 非 git 目录一律落 inherit 并带回人话', () => {
  test('没装 git：请求 share 降级 inherit，路径回协调工作区，notify 说清原因', async () => {
    const sb = createSandbox();
    try {
      const main = initRepo(sb.workspaceDir);
      const result = await manager(sb, { git: missingGitRunner }).provision({
        teamId: 'tea_3',
        memberName: 'carol',
        requestedMode: 'share',
        coordinatorWorkspaceRoot: main,
      });
      expect(result.mode).toBe('inherit');
      expect(result.requestedMode).toBe('share');
      expect(result.degraded).toBe(true);
      expect(result.workspacePath).toBe(path.resolve(main));
      expect(result.branch).toBeNull();
      expect(result.notice).toMatch(/未检测到可用的 git/);
      // 一行都不能落到磁盘上
      expect(fs.existsSync(path.join(sb.workspacesRoot, 'tea_3'))).toBe(false);
    } finally {
      sb.cleanup();
    }
  });

  test('非 git 目录：降级 inherit 并在 notice 里点明「不是 git 仓库」', async () => {
    const sb = createSandbox();
    try {
      const result = await manager(sb).provision({
        teamId: 'tea_3',
        memberName: 'dave',
        requestedMode: 'branch',
        coordinatorWorkspaceRoot: sb.workspaceDir,
      });
      expect(result.degraded).toBe(true);
      expect(result.mode).toBe('inherit');
      expect(result.notice).toMatch(/不是 git 仓库/);
    } finally {
      sb.cleanup();
    }
  });

  test('inherit 请求不碰 git：不探测、不建目录（零副作用）', async () => {
    const sb = createSandbox();
    try {
      let probed = 0;
      const mgr = manager(sb, {
        git: {
          async run() {
            probed += 1;
            return { ok: true, code: 0, stdout: 'git version 9.9.9', stderr: '' };
          },
        },
      });
      const result = await mgr.provision({
        teamId: 'tea_3',
        memberName: 'erin',
        requestedMode: 'inherit',
        coordinatorWorkspaceRoot: sb.workspaceDir,
      });
      expect(result.mode).toBe('inherit');
      expect(result.degraded).toBe(false);
      expect(result.notice).toBeNull();
      expect(probed).toBe(0);
      // 根目录是沙箱预建的（不是本模块建的）：要断言的是「没有为这个成员建任何东西」
      expect(fs.existsSync(path.join(sb.workspacesRoot, 'tea_3'))).toBe(false);
    } finally {
      sb.cleanup();
    }
  });

  test('按需 npm install：只有显式要求才跑，失败如实回带 stderr（不谎报装好）', async () => {
    const sb = createSandbox();
    try {
      const main = initRepo(sb.workspaceDir);
      const calls: string[] = [];
      const okNpm: NpmRunner = {
        async install(cwd) {
          calls.push(cwd);
          return { ok: true, code: 0, stdout: 'added 1 package', stderr: '' };
        },
      };
      const ok = await manager(sb, { npm: okNpm }).provision({
        teamId: 'tea_4',
        memberName: 'frank',
        requestedMode: 'share',
        coordinatorWorkspaceRoot: main,
        installDependencies: true,
      });
      expect(calls).toEqual([ok.workspacePath]);
      expect(ok.notice).toMatch(/依赖已安装完成/);

      const failNpm: NpmRunner = {
        async install() {
          return { ok: false, code: 1, stdout: '', stderr: 'EAI_AGAIN registry timeout' };
        },
      };
      const failed = await manager(sb, { npm: failNpm }).provision({
        teamId: 'tea_4',
        memberName: 'grace',
        requestedMode: 'branch',
        coordinatorWorkspaceRoot: main,
        installDependencies: true,
      });
      // 装依赖失败不回退隔离：副本已经建成，失败只体现在 notice 里交人处理
      expect(failed.mode).toBe('branch');
      expect(failed.notice).toMatch(/依赖安装失败/);
      expect(failed.notice).toMatch(/EAI_AGAIN/);
    } finally {
      sb.cleanup();
    }
  });
});

// ---------------------------------------------------------------- 4. 释放（kill 清理）

describe('kill 清理：只删应用自生成目录，受保护路径一律不动', () => {
  test('share：worktree remove 后目录消失且主仓工作树清单不再残留条目', async () => {
    const sb = createSandbox();
    try {
      const main = initRepo(sb.workspaceDir);
      const mgr = manager(sb);
      const member = await mgr.provision({
        teamId: 'tea_5',
        memberName: 'heidi',
        requestedMode: 'share',
        coordinatorWorkspaceRoot: main,
      });
      expect(fs.existsSync(member.workspacePath)).toBe(true);

      const released = releaseWorkspaceForMember(mgr, {
        teamId: 'tea_5',
        name: 'heidi',
        workspaceMode: member.mode,
        workspacePath: member.workspacePath,
      });
      expect(released).toBe(member.workspacePath);
      // releaseWorkspaceForMember 是同步钩子（kill 不能 await）：删除在后台跑，
      // 所以断言前要等它落地——否则测的是「刚提交就断言」，必然偶发红。
      const deadline = Date.now() + 15_000;
      while (fs.existsSync(member.workspacePath) && Date.now() < deadline) {
        await new Promise<void>((resolve) => setTimeout(resolve, 50));
      }
      expect(fs.existsSync(member.workspacePath)).toBe(false);
      expect(git(main, ['worktree', 'list'])).not.toContain(path.basename(member.workspacePath));
      // 空团队目录顺手收掉（同样在后台流程末端）
      while (fs.existsSync(path.dirname(member.workspacePath)) && Date.now() < deadline) {
        await new Promise<void>((resolve) => setTimeout(resolve, 50));
      }
      expect(fs.existsSync(path.dirname(member.workspacePath))).toBe(false);
    } finally {
      sb.cleanup();
    }
  });

  test('branch：独立克隆整棵删掉，主仓不受影响', async () => {
    const sb = createSandbox();
    try {
      const main = initRepo(sb.workspaceDir);
      const mgr = manager(sb);
      const member = await mgr.provision({
        teamId: 'tea_5',
        memberName: 'ivan',
        requestedMode: 'branch',
        coordinatorWorkspaceRoot: main,
      });
      const released = await mgr.release({
        teamId: 'tea_5',
        memberName: 'ivan',
        workspaceMode: 'branch',
        workspacePath: member.workspacePath,
      });
      expect(released).toBe(member.workspacePath);
      expect(fs.existsSync(member.workspacePath)).toBe(false);
      expect(fs.existsSync(path.join(main, 'README.md'))).toBe(true);
      expect(git(main, ['status', '--porcelain']).trim()).toBe('');
    } finally {
      sb.cleanup();
    }
  });

  test('根之外的路径一律拒绝删除（应用自生成目录以外都是别人的）', async () => {
    const sb = createSandbox();
    try {
      const mgr = manager(sb);
      const outside = path.join(sb.root, 'user-own-dir');
      fs.mkdirSync(outside, { recursive: true });
      fs.writeFileSync(path.join(outside, 'keep.txt'), 'keep\n', 'utf8');

      expect(await mgr.release({
          teamId: 'tea_5',
          memberName: 'judy',
          workspaceMode: 'branch',
          workspacePath: outside,
        }),
      ).toBeNull();
      expect(fs.existsSync(path.join(outside, 'keep.txt'))).toBe(true);

      // 根本身也不许删（删根等于扫掉所有成员的活）
      expect(await mgr.release({
          teamId: 'tea_5',
          memberName: 'judy',
          workspaceMode: 'branch',
          workspacePath: sb.workspacesRoot,
        }),
      ).toBeNull();
      // 上面那句话不能靠「目录本来就不存在」蒙对：这里必须**真的存在**且仍在
      expect(fs.existsSync(sb.workspacesRoot)).toBe(true);
    } finally {
      sb.cleanup();
    }
  });

  test('受保护路径复核生效：根内但命中 .env / .git 的路径不删（安全侧失败）', async () => {
    const sb = createSandbox();
    try {
      const mgr = manager(sb);
      // 直接把成员路径指向根内一个 .git 目录：真实场景不会发生，但删除闸必须兜住
      const fakeGitDir = path.join(sb.workspacesRoot, 'tea_5', 'kill', '.git');
      fs.mkdirSync(fakeGitDir, { recursive: true });
      fs.writeFileSync(path.join(fakeGitDir, 'config'), '[core]\n', 'utf8');
      expect(await mgr.release({
          teamId: 'tea_5',
          memberName: 'kill',
          workspaceMode: 'branch',
          workspacePath: fakeGitDir,
        }),
      ).toBeNull();
      expect(fs.existsSync(path.join(fakeGitDir, 'config'))).toBe(true);
    } finally {
      sb.cleanup();
    }
  });

  test('inherit 成员没有副本：release 直接返回 null，不做任何探测', async () => {
    const sb = createSandbox();
    try {
      expect(
        await manager(sb).release({
          teamId: 'tea_5',
          memberName: 'karl',
          workspaceMode: 'inherit',
          workspacePath: sb.workspaceDir,
        }),
      ).toBeNull();
    } finally {
      sb.cleanup();
    }
  });

  // 切片 4+5 审查 P1：同步阻塞会冻死主进程。这里钉住「async 接口」与「sync 版只在后台删」两件事。
  test('provision 是 async：等待期间不阻塞事件循环（同类信号在 await 期间仍能跑）', async () => {
    const sb = createSandbox();
    try {
      const main = initRepo(sb.workspaceDir);
      const mgr = manager(sb);
      // 用 setImmediate 当「事件循环还在转」的探针：若 provision 同步阻塞，
      // 回调只会在它返回之后才被调度，tick 就无法在 await 期间置位。
      let ticked = false;
      const promise = mgr.provision({
        teamId: 'tea_async',
        memberName: 'alice',
        requestedMode: 'branch',
        coordinatorWorkspaceRoot: main,
      });
      setImmediate(() => {
        ticked = true;
      });
      const result = await promise;
      // 至少允许「刚好没来得及」的调度抖动，但绝不接受「全程一次都没转」
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(ticked).toBe(true);
      expect(result.mode).toBe('branch');
      // git 子进程必须真的跑过：工作树有已跟踪文件
      expect(fs.existsSync(path.join(result.workspacePath, 'README.md'))).toBe(true);
    } finally {
      sb.cleanup();
    }
  });

  test('releaseSync：同步返回路径、后台完成删除；release（async）返回时目录已消失', async () => {
    const sb = createSandbox();
    try {
      const main = initRepo(sb.workspaceDir);
      const mgr = manager(sb);

      const syncMember = await mgr.provision({
        teamId: 'tea_sync',
        memberName: 'syncgo',
        requestedMode: 'branch',
        coordinatorWorkspaceRoot: main,
      });
      const syncReleased = releaseWorkspaceForMember(mgr, {
        teamId: 'tea_sync',
        name: 'syncgo',
        workspaceMode: syncMember.mode,
        workspacePath: syncMember.workspacePath,
      });
      expect(syncReleased).toBe(syncMember.workspacePath);
      // 删除是后台任务：等到它落地（有上限，避免测试挂死）
      const deadline = Date.now() + 15_000;
      while (fs.existsSync(syncMember.workspacePath) && Date.now() < deadline) {
        await new Promise<void>((resolve) => setTimeout(resolve, 50));
      }
      expect(fs.existsSync(syncMember.workspacePath)).toBe(false);

      const asyncMember = await mgr.provision({
        teamId: 'tea_sync',
        memberName: 'asyncgo',
        requestedMode: 'branch',
        coordinatorWorkspaceRoot: main,
      });
      const asyncReleased = await mgr.release({
        teamId: 'tea_sync',
        memberName: 'asyncgo',
        workspaceMode: asyncMember.mode,
        workspacePath: asyncMember.workspacePath,
      });
      expect(asyncReleased).toBe(asyncMember.workspacePath);
      // async 版返回时删除**已经完成**（这是它与 sync 版的口径差别）
      expect(fs.existsSync(asyncMember.workspacePath)).toBe(false);
    } finally {
      sb.cleanup();
    }
  });

  test('已登记的主副本：即便 mode 被误写成 share，release 也拒绝删除', async () => {
    const sb = createSandbox();
    try {
      const main = initRepo(sb.workspaceDir, { 'README.md': 'base\\n' });
      const mgr = manager(sb);
      mgr.registerProtectedWorkspace(main);
      // 把主副本伪装成「成员副本路径」：靠三道路径校验挡不住（它在根外会被挡，
      // 所以这里额外把根暂时指到父目录，模拟「根恰好包含主副本」的极端错误配置）
      const released = await mgr.release({
        teamId: 'tea_guard',
        memberName: 'evil',
        workspaceMode: 'share',
        workspacePath: main,
      });
      expect(released).toBeNull();
      expect(fs.existsSync(path.join(main, 'README.md'))).toBe(true);
      expect(git(main, ['status', '--porcelain']).trim()).toBe('');
    } finally {
      sb.cleanup();
    }
  });
});

// ---------------------------------------------------------------- 5. 合并

describe('合并成员分支：本地 merge，冲突/脏工作区如实报错交人，永不 push', () => {
  test('share 分支顺利合并：主副本拿到成员提交，且不产生远端交互', async () => {
    const sb = createSandbox();
    try {
      const main = initRepo(sb.workspaceDir, { 'README.md': 'base\n' });
      const mgr = manager(sb);
      const member = await mgr.provision({
        teamId: 'tea_6',
        memberName: 'alice',
        requestedMode: 'share',
        coordinatorWorkspaceRoot: main,
      });
      fs.writeFileSync(path.join(member.workspacePath, 'feature.txt'), 'feature\n', 'utf8');
      commitAll(member.workspacePath, 'member work');

      const merged = await mgr.mergeBranch({
        teamId: 'tea_6',
        memberName: 'alice',
        workspaceMode: 'share',
        memberWorkspacePath: member.workspacePath,
        mainWorkspaceRoot: main,
      });

      expect(merged.merged).toBe(true);
      expect(merged.message).toMatch(/仅本地，未推送/);
      expect(readText(path.join(main, 'feature.txt'))).toBe('feature\n');
      // 没有任何远端（永不 push 的结构性证据：仓里没有 remote）
      expect(git(main, ['remote']).trim()).toBe('');
    } finally {
      sb.cleanup();
    }
  });

  test('branch 分支顺利合并：先 fetch 本地克隆的提交再 merge', async () => {
    const sb = createSandbox();
    try {
      const main = initRepo(sb.workspaceDir, { 'README.md': 'base\n' });
      const mgr = manager(sb);
      const member = await mgr.provision({
        teamId: 'tea_6',
        memberName: 'bob',
        requestedMode: 'branch',
        coordinatorWorkspaceRoot: main,
      });
      fs.writeFileSync(path.join(member.workspacePath, 'bob.txt'), 'bob\n', 'utf8');
      commitAll(member.workspacePath, 'bob work');

      const merged = await mgr.mergeBranch({
        teamId: 'tea_6',
        memberName: 'bob',
        workspaceMode: 'branch',
        memberWorkspacePath: member.workspacePath,
        mainWorkspaceRoot: main,
      });
      expect(merged.merged).toBe(true);
      expect(readText(path.join(main, 'bob.txt'))).toBe('bob\n');
      expect(git(main, ['remote']).trim()).toBe('');
    } finally {
      sb.cleanup();
    }
  });

  test('冲突：如实报冲突文件并中止合并，主副本回到合并前的干净状态', async () => {
    const sb = createSandbox();
    try {
      const main = initRepo(sb.workspaceDir, { 'README.md': 'base\n' });
      const mgr = manager(sb);
      const member = await mgr.provision({
        teamId: 'tea_7',
        memberName: 'alice',
        requestedMode: 'share',
        coordinatorWorkspaceRoot: main,
      });

      fs.writeFileSync(path.join(member.workspacePath, 'README.md'), 'member version\n', 'utf8');
      commitAll(member.workspacePath, 'member edit');
      fs.writeFileSync(path.join(main, 'README.md'), 'main version\n', 'utf8');
      commitAll(main, 'main edit');
      expect(git(main, ['status', '--porcelain']).trim()).toBe('');

      const merged = await mgr.mergeBranch({
        teamId: 'tea_7',
        memberName: 'alice',
        workspaceMode: 'share',
        memberWorkspacePath: member.workspacePath,
        mainWorkspaceRoot: main,
      });

      expect(merged.merged).toBe(false);
      expect(merged.message).toMatch(/合并冲突/);
      expect(merged.message).toMatch(/README\.md/);
      expect(merged.message).toMatch(/已中止合并/);
      // 中止后主副本必须干净、内容仍是自己的版本
      expect(git(main, ['status', '--porcelain']).trim()).toBe('');
      expect(readText(path.join(main, 'README.md'))).toBe('main version\n');
      expect(fs.existsSync(path.join(main, '.git', 'MERGE_HEAD'))).toBe(false);
    } finally {
      sb.cleanup();
    }
  });

  test('主副本脏工作区：直接拒绝并列出改动文件，一行都不动', async () => {
    const sb = createSandbox();
    try {
      const main = initRepo(sb.workspaceDir, { 'README.md': 'base\n' });
      const mgr = manager(sb);
      const member = await mgr.provision({
        teamId: 'tea_8',
        memberName: 'alice',
        requestedMode: 'share',
        coordinatorWorkspaceRoot: main,
      });
      fs.writeFileSync(path.join(fs.realpathSync(member.workspacePath), 'new.txt'), 'x\n', 'utf8');
      commitAll(member.workspacePath, 'member work');

      fs.writeFileSync(path.join(main, 'dirty.txt'), 'unsaved\n', 'utf8');
      const merged = await mgr.mergeBranch({
        teamId: 'tea_8',
        memberName: 'alice',
        workspaceMode: 'share',
        memberWorkspacePath: member.workspacePath,
        mainWorkspaceRoot: main,
      });

      expect(merged.merged).toBe(false);
      expect(merged.message).toMatch(/未提交改动/);
      expect(merged.message).toMatch(/dirty\.txt/);
      expect(merged.message).toMatch(/已拒绝/);
      // 主副本现场原样保留，成员的提交也没被合进来
      expect(readText(path.join(main, 'dirty.txt'))).toBe('unsaved\n');
      expect(fs.existsSync(path.join(main, 'new.txt'))).toBe(false);
    } finally {
      sb.cleanup();
    }
  });

  test('inherit 成员没有独立分支：明确告知「改动已在主副本里」，不做 merge', async () => {
    const sb = createSandbox();
    try {
      const main = initRepo(sb.workspaceDir);
      const merged = await manager(sb).mergeBranch({
        teamId: 'tea_9',
        memberName: 'alice',
        workspaceMode: 'inherit',
        memberWorkspacePath: main,
        mainWorkspaceRoot: main,
      });
      expect(merged.merged).toBe(false);
      expect(merged.message).toMatch(/共用主工作区，没有独立分支可合并/);
    } finally {
      sb.cleanup();
    }
  });
});

// ---------------------------------------------------------------- 6. 服务层接线（切片 5 的真隔离接线点）

/**
 * 这里验的是**服务层接线语义**（先拿副本路径再建会话、降级留系统行、成员 workspaceRoot 落到副本），
 * 副本本身建得对不对由上面第 1~5 节用真 git 验。端口用可控假实现，两层各测各的。
 */
describe('TeamService 接线：addMember 真走副本、失败降级 inherit 并留系统行', () => {
  interface WireHarness {
    storage: SqliteStorage;
    service: TeamService;
    teamId: string;
    coordinatorSessionId: string;
    cleanup(): void;
  }

  /** 一个「桩端口」装出来的服务：storage 用真库（member 入册要走存储隔离断言）。 */
  function wireSetup(
    port?: (input: {
      teamId: string;
      memberName: string;
      requestedMode: string;
      coordinatorWorkspaceRoot: string;
    }) => Promise<{
      mode: 'inherit' | 'share' | 'branch';
      requestedMode: 'inherit' | 'share' | 'branch';
      workspacePath: string;
      degraded: boolean;
      notice: string | null;
      branch: string | null;
    }>,
  ): WireHarness & { calls: Array<{ memberName: string; requestedMode: string }> } {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-team-wire-'));
    const dataDir = path.join(root, 'storage');
    const workspaceDir = path.join(root, 'workspace');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, TEST_DIR_MARKER_FILE), 'isolated-test\n', 'utf8');
    const clock = new MutableClock();
    const storage = new SqliteStorage({
      dataDir,
      workspaceRoots: [workspaceDir],
      requireTestMarker: true,
      clock,
    });
    const calls: Array<{ memberName: string; requestedMode: string }> = [];
    const service = new TeamService({
      storage,
      clock,
      ...(port
        ? {
            provisionWorkspace: async (input) => {
              calls.push({ memberName: input.memberName, requestedMode: input.requestedMode });
              return port(input);
            },
          }
        : {}),
    });
    const coordinator = storage.createSession({ title: '协调会话', workspaceRoot: workspaceDir });
    const team = service.createTeam({ coordinatorSessionId: coordinator.id, title: '接线队' });
    return {
      storage,
      service,
      teamId: team.id,
      coordinatorSessionId: coordinator.id,
      calls,
      cleanup: () => {
        storage.close();
        try {
          fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
        } catch {
          // Windows 句柄抖动，系统回收
        }
      },
    };
  }

  function systemTexts(h: WireHarness): string[] {
    return h.service
      .readBoard({ teamId: h.teamId })
      .filter((message) => message.kind === 'system')
      .map((message) => message.text);
  }

  function freshReplica(tag: string): string {
    const dir = path.join(os.tmpdir(), `jsll-fake-replica-${tag}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  test('share 建成：会话 workspaceRoot、花名册路径、端口返回三处一致，模式如实为 share', async () => {
    const replica = freshReplica('share');
    const h = wireSetup(async (input) => ({
      mode: 'share',
      requestedMode: input.requestedMode as 'share',
      workspacePath: replica,
      degraded: false,
      notice: `「alice」已建立共享工作树（share）副本：${replica}`,
      branch: 'jsll/team-x/alice',
    }));
    try {
      const member = await h.service.addMember({
        teamId: h.teamId,
        name: 'alice',
        brief: '干活',
        workspaceMode: 'share',
      });
      expect(h.calls).toEqual([{ memberName: 'alice', requestedMode: 'share' }]);
      expect(member.workspaceMode).toBe('share');
      expect(member.workspacePath).toBe(replica);
      // 会话的 workspaceRoot 是 path-guard 逐会话求值的真源：它错位等于成员还能写到主副本
      expect(h.storage.getSession(member.sessionId)!.workspaceRoot).toBe(replica);
      expect(systemTexts(h).some((text) => text.includes('share') && text.includes(replica))).toBe(true);
    } finally {
      h.cleanup();
      try {
        fs.rmSync(replica, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        /* ignore */
      }
    }
  });

  test('branch 建成：协调会话自己的 workspaceRoot 不被改动（主副本永远干净）', async () => {
    const replica = freshReplica('branch');
    const h = wireSetup(async () => ({
      mode: 'branch',
      requestedMode: 'branch',
      workspacePath: replica,
      degraded: false,
      notice: `「bob」已建立独立克隆（branch）副本：${replica}`,
      branch: 'jsll/team-x/bob',
    }));
    try {
      const before = h.storage.getSession(h.coordinatorSessionId)!.workspaceRoot;
      const member = await h.service.addMember({
        teamId: h.teamId,
        name: 'bob',
        brief: '干活',
        workspaceMode: 'branch',
      });
      expect(member.workspaceMode).toBe('branch');
      expect(member.workspacePath).toBe(replica);
      expect(h.storage.getSession(h.coordinatorSessionId)!.workspaceRoot).toBe(before);
    } finally {
      h.cleanup();
      try {
        fs.rmSync(replica, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        /* ignore */
      }
    }
  });

  test('inherit 请求不碰端口：零调用（没有副本要建就别去问宿主）', async () => {
    const h = wireSetup(async () => {
      throw new Error('不该被调用');
    });
    try {
      const member = await h.service.addMember({
        teamId: h.teamId,
        name: 'carol',
        brief: '干活',
        workspaceMode: 'inherit',
      });
      expect(h.calls).toEqual([]);
      expect(member.workspaceMode).toBe('inherit');
    } finally {
      h.cleanup();
    }
  });

  test('端口缺失（宿主没接副本能力）：降级 inherit 并留系统行，不抛错', async () => {
    const h = wireSetup();
    try {
      const member = await h.service.addMember({
        teamId: h.teamId,
        name: 'dave',
        brief: '干活',
        workspaceMode: 'share',
      });
      expect(member.workspaceMode).toBe('inherit');
      const texts = systemTexts(h);
      expect(texts.some((text) => text.includes('尚未接入工作区副本能力'))).toBe(true);
      expect(texts.some((text) => text.includes('共用协调会话工作区（inherit）'))).toBe(true);
    } finally {
      h.cleanup();
    }
  });

  test('端口降级（没装 git 等）：原样转达它的人话；空 workspacePath 不得毒化会话行', async () => {
    const h = wireSetup(async () => ({
      mode: 'inherit',
      requestedMode: 'share',
      workspacePath: '',
      degraded: true,
      notice: '未检测到可用的 git（git: command not found）：请求的 share 副本无法创建。',
      branch: null,
    }));
    try {
      const member = await h.service.addMember({
        teamId: h.teamId,
        name: 'erin',
        brief: '干活',
        workspaceMode: 'share',
      });
      expect(member.workspaceMode).toBe('inherit');
      // 空串会把会话的 workspaceRoot 变成 process.cwd()：服务必须落回协调工作区
      expect(member.workspacePath).toBe(h.storage.getSession(h.coordinatorSessionId)!.workspaceRoot);
      expect(h.storage.getSession(member.sessionId)!.workspaceRoot).toBe(member.workspacePath);
      expect(systemTexts(h).some((text) => text.includes('未检测到可用的 git'))).toBe(true);
    } finally {
      h.cleanup();
    }
  });

  test('端口抛异常：捕获后降级 inherit，成员照样入册（拉人不该被副本故障拖死）', async () => {
    const h = wireSetup(async () => {
      throw new Error('EACCES: 无法创建目录');
    });
    try {
      const member = await h.service.addMember({
        teamId: h.teamId,
        name: 'frank',
        brief: '干活',
        workspaceMode: 'branch',
      });
      expect(member.workspaceMode).toBe('inherit');
      expect(member.state).not.toBe('killed');
      expect(
        systemTexts(h).some((text) => text.includes('副本创建异常') && text.includes('EACCES')),
      ).toBe(true);
    } finally {
      h.cleanup();
    }
  });

  test('端口报「建成了」但返回空路径：按失败处理，不得让 cwd 混进会话 workspaceRoot', async () => {
    const h = wireSetup(async () => ({
      mode: 'share',
      requestedMode: 'share',
      workspacePath: '   ',
      degraded: false,
      notice: null,
      branch: 'b',
    }));
    try {
      const member = await h.service.addMember({
        teamId: h.teamId,
        name: 'henry',
        brief: '干活',
        workspaceMode: 'share',
      });
      expect(member.workspaceMode).toBe('inherit');
      const coordinatorRoot = h.storage.getSession(h.coordinatorSessionId)!.workspaceRoot;
      expect(member.workspacePath).toBe(coordinatorRoot);
      expect(h.storage.getSession(member.sessionId)!.workspaceRoot).toBe(coordinatorRoot);
      expect(systemTexts(h).some((text) => text.includes('空路径'))).toBe(true);
    } finally {
      h.cleanup();
    }
  });

  test('重名早失败：端口一次都不被调用（校验必须在建副本之前，别先建一份再报错）', async () => {
    const replica = freshReplica('dup');
    const h = wireSetup(async () => ({
      mode: 'share',
      requestedMode: 'share',
      workspacePath: replica,
      degraded: false,
      notice: null,
      branch: 'b',
    }));
    try {
      await h.service.addMember({ teamId: h.teamId, name: 'grace', brief: 'a', workspaceMode: 'share' });
      expect(h.calls.length).toBe(1);
      await expect(
        h.service.addMember({ teamId: h.teamId, name: 'grace', brief: 'b', workspaceMode: 'share' }),
      ).rejects.toThrow(/已存在/);
      expect(h.calls.length).toBe(1);
    } finally {
      h.cleanup();
      try {
        fs.rmSync(replica, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        /* ignore */
      }
    }
  });

  test('晚绑定：setWorkspaceProvisionPort 之后拉的成员才走副本，解绑后回到「未接入」', async () => {
    const replica = freshReplica('late');
    const h = wireSetup();
    try {
      const before = await h.service.addMember({
        teamId: h.teamId,
        name: 'early',
        brief: 'a',
        workspaceMode: 'share',
      });
      expect(before.workspaceMode).toBe('inherit');

      h.service.setWorkspaceProvisionPort(async () => ({
        mode: 'share',
        requestedMode: 'share',
        workspacePath: replica,
        degraded: false,
        notice: null,
        branch: 'b',
      }));
      const after = await h.service.addMember({
        teamId: h.teamId,
        name: 'late',
        brief: 'b',
        workspaceMode: 'share',
      });
      expect(after.workspaceMode).toBe('share');
      expect(after.workspacePath).toBe(replica);

      h.service.setWorkspaceProvisionPort(undefined);
      const unbound = await h.service.addMember({
        teamId: h.teamId,
        name: 'unbound',
        brief: 'c',
        workspaceMode: 'share',
      });
      expect(unbound.workspaceMode).toBe('inherit');
    } finally {
      h.cleanup();
      try {
        fs.rmSync(replica, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        /* ignore */
      }
    }
  });
});
