import { describe, expect, it } from 'vitest';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';

// 同一份脚本也由 npm 直接运行。
const entry = '../../scripts/quality/engine.mjs';
const { verifyTests, verifyFrozen, desktopHashes, assertBuiltDesktop, safeDirectory, revision } = await import(entry);
const sample = () => ({
  success: true, numTotalTests: 1, numPassedTests: 1, numFailedTests: 0, numPendingTests: 0, numTodoTests: 0,
  testResults: [{name: path.resolve('tests/a.test.ts'), status: 'passed', assertionResults: [{status: 'passed'}]}],
});
describe('完整工程检查', () => {
  it('候选工作树字节不变时仍能发现暂存归属变化', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'quality-index-'));
    try {
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
      const git = (...args: string[]) => execFileSync('git', [
        '-c', 'user.name=fixture', '-c', 'user.email=test@example.invalid', '-c', 'core.hooksPath=.empty-hooks', ...args,
      ], { cwd: root, env, stdio: 'pipe' });
      git('init', '-q');
      git('commit', '--allow-empty', '-qm', 'base');
      fs.writeFileSync(path.join(root, 'a.ts'), 'alpha');
      fs.writeFileSync(path.join(root, 'b.ts'), 'beta');
      const before = revision(root);
      git('add', 'a.ts');
      const after = revision(root);
      expect(before.clean).toBe(false);
      expect(after).toMatchObject({clean:false, head:before.head, tree:before.tree, fingerprint:before.fingerprint});
      expect(after).not.toEqual(before);
      expect(after.indexSha256).toBe(createHash('sha256').update(git('ls-files', '--stage', '-z')).digest('hex'));
      expect(revision(root)).toEqual(after);
    } finally {
      fs.rmSync(root, {recursive:true, force:true, maxRetries:3});
    }
  });
  it('报告逐文件逐断言与独立清单对齐，拒绝零用例、漏跑、重复或跳过', () => {
    const report = sample();
    const expected = ['tests/a.test.ts'];
    expect(verifyTests(process.cwd(), report, expected)).toEqual({files:1, total:1, passed:1, skipped:0});
    expect(() => verifyTests(process.cwd(), report, [])).toThrow(/清单/);
    expect(() => verifyTests(process.cwd(), report, [...expected, 'tests/b.test.ts'])).toThrow(/b\.test/);
    expect(() => verifyTests(process.cwd(), {...report, testResults: [...report.testResults,...report.testResults]}, expected)).toThrow(/重复/);
    expect(() => verifyTests(process.cwd(), {...report, numPendingTests:1}, expected)).toThrow(/汇总/);
    report.testResults[0].assertionResults[0].status = 'pending';
    expect(() => verifyTests(process.cwd(), report, expected)).toThrow(/跳过/);
    report.testResults[0].assertionResults = [];
    expect(() => verifyTests(process.cwd(), report, expected)).toThrow(/无用例/);
  });
  it('冻结文件缺失、工作树字节漂移均拦截', () => {
    const filename = 'package.json';
    const digest = createHash('sha256').update(fs.readFileSync(filename)).digest('hex');
    expect(() => verifyFrozen(process.cwd(), {[filename]:digest})).not.toThrow();
    expect(() => verifyFrozen(process.cwd(), {[filename]:'0'.repeat(64)})).toThrow(/package.json/);
    expect(() => verifyFrozen(process.cwd(), {})).toThrow(/空/);
    expect(() => verifyFrozen(process.cwd(), {'not-present':digest})).toThrow();
  });
  it('渲染资源变化后禁止复用构建回执，证据目录拒绝联接', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'engine-'));
    try {
      for (const name of ['main/index.js','preload/index.cjs','renderer/index.html','renderer/assets/a.js']) {
        const file = path.join(root,'out',name);
        fs.mkdirSync(path.dirname(file),{recursive:true});
        fs.writeFileSync(file, name);
      }
      const engine = {desktop: desktopHashes(root)};
      assertBuiltDesktop(root, engine);
      fs.appendFileSync(path.join(root,'out/renderer/assets/a.js'),'!');
      expect(() => assertBuiltDesktop(root, engine)).toThrow(/产物/);
      fs.symlinkSync(path.join(root, 'out'), path.join(root, 'evidence'), 'junction');
      expect(() => safeDirectory(root, ['evidence','quality'])).toThrow(/目录/);
      expect(fs.existsSync(path.join(root,'out/quality'))).toBe(false);
    } finally {
      const link = path.join(root,'evidence');
      if (fs.lstatSync(link,{throwIfNoEntry:false})?.isSymbolicLink()) fs.unlinkSync(link);
      fs.rmSync(root, {recursive:true,force:true});
    }
  });
});
