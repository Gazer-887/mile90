import { execFile } from 'node:child_process';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { collectReviewGitDiff, getReviewGitContext } from '../../src/host/review-git.js';
import { getLocale, translate } from '../../src/shared/i18n/index.js';

vi.mock('node:child_process', () => ({ execFile: vi.fn() }));

type GitCallback = (
  error: (Omit<NodeJS.ErrnoException, 'code'> & { killed?: boolean; code?: string | number | null }) | null,
  stdout: Buffer,
  stderr: Buffer,
) => void;

const mockedExecFile = vi.mocked(execFile);

describe('审查 Git 子进程错误边界', () => {
  beforeEach(() => {
    mockedExecFile.mockReset();
  });

  it('maxBuffer 终止不能被误读为空成功结果', async () => {
    mockedExecFile.mockImplementation(((_command: string, _args: string[], _options: unknown, callback: GitCallback) => {
      callback(Object.assign(new Error('maxBuffer length exceeded'), { killed: true, code: null }), Buffer.alloc(0), Buffer.alloc(0));
    }) as typeof execFile);

    await expect(collectReviewGitDiff({
      workspaceRoot: process.cwd(),
      target: { kind: 'uncommitted' },
      signal: new AbortController().signal,
    })).rejects.toThrow(translate(getLocale(), 'errors.hostStage.reviewGitFailed'));
  });

  it('Git 可执行文件缺失返回本地化不可用错误', async () => {
    mockedExecFile.mockImplementation(((_command: string, _args: string[], _options: unknown, callback: GitCallback) => {
      callback(Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' }), Buffer.alloc(0), Buffer.alloc(0));
    }) as typeof execFile);

    await expect(collectReviewGitDiff({
      workspaceRoot: process.cwd(),
      target: { kind: 'uncommitted' },
      signal: new AbortController().signal,
    })).rejects.toThrow(translate(getLocale(), 'errors.hostStage.reviewGitUnavailable'));
  });

  it('单文件补丁超过缓冲上限时继续采集其余文件', async () => {
    const root = process.cwd();
    mockedExecFile.mockImplementation(((_command: string, args: string[], _options: unknown, callback: GitCallback) => {
      const patch = 'diff --git a/small.ts b/small.ts\n+const small = true;\n';
      const result = args.includes('--show-toplevel') ? root
        : args.includes('--verify') ? 'abcd'
        : args.includes('--numstat') ? '1\t0\tlarge.ts\u00001\t0\tsmall.ts\u0000'
        : args.includes(':(literal)small.ts') ? patch : '';
      const error = args.includes(':(literal)large.ts')
        ? Object.assign(new Error('stdout maxBuffer length exceeded'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }) : null;
      callback(error, Buffer.from(result), Buffer.alloc(0));
    }) as typeof execFile);

    const result = await collectReviewGitDiff({ workspaceRoot: root, target: { kind: 'uncommitted' }, signal: new AbortController().signal });
    expect(result.truncatedFiles).toEqual(['large.ts']);
    expect(result.changedFiles).toEqual(['small.ts']);
    expect(result.diffText).toContain('+const small = true;');
  });

  it('只改暂存对象时脏摘要也变化，Git 上下文使用同一指纹', async () => {
    const root = process.cwd();
    let indexObject = 'bbbb';
    mockedExecFile.mockImplementation(((_command: string, args: string[], _options: unknown, callback: GitCallback) => {
      const porcelainV2 = `1 M. N... 100644 100644 100644 aaaa ${indexObject} unchanged-worktree.ts\0`;
      const result = args.includes('--show-toplevel') ? root
        : args.includes('--porcelain=v2') ? porcelainV2
        : args.includes('status') ? 'M  unchanged-worktree.ts\0'
        : args.includes('rev-parse') ? 'abcd'
        : args.includes('log') ? 'abcd\tabcd\t2026-12-05T00:00:00Z\tSnapshot\n' : '';
      callback(null, Buffer.from(result), Buffer.alloc(0));
    }) as typeof execFile);
    const input = { workspaceRoot: root, target: { kind: 'uncommitted' as const }, signal: new AbortController().signal };
    const first = await collectReviewGitDiff(input);
    indexObject = 'cccc';
    const second = await collectReviewGitDiff(input);
    expect(first.dirtyDigest).not.toBe(second.dirtyDigest);
    expect((await getReviewGitContext(root)).dirtyDigest).toBe(second.dirtyDigest);
  });

  it('SHA-256 仓库的未出生 HEAD 使用同格式的空树', async () => {
    const root = process.cwd();
    mockedExecFile.mockImplementation(((_command: string, args: string[], _options: unknown, callback: GitCallback) => {
      const result = args.includes('--show-toplevel') ? root : args.includes('--show-object-format') ? 'sha256\n' : '';
      const error = args.includes('--verify') ? Object.assign(new Error('No HEAD'), { code: 128 }) : null;
      callback(error, Buffer.from(result), Buffer.alloc(0));
    }) as typeof execFile);
    const result = await collectReviewGitDiff({ workspaceRoot: root, target: { kind: 'uncommitted' }, signal: new AbortController().signal });
    const diffArgs = mockedExecFile.mock.calls.find(([, args]) => Array.isArray(args) && args.includes('--numstat'))?.[1];
    expect(result.headSha).toBeNull();
    expect(diffArgs).toContain('6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321');
  });
});
