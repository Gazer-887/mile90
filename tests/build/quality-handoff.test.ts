import { it, expect } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const entry = '../../scripts/quality/handoff.mjs';
const { inspectHistory, checkRecords } = await import(entry);
it('历史回放区分主审结果与独审原文，漏扫新目录和失败项不可洗绿', () => {
  const log = 'ok   LF   ok   2 a.ts\nFILES=1 BOM=0 CRLF=0 CTRL=0\n Tests  10 passed (10)';
  const report = inspectHistory(['a.ts','new/b.ts'], log, '0', '**Standards: FAIL**\nSpec: PASS','已补测\nVisual FAIL');
  expect(report).toMatchObject({missing:['new/b.ts'], tests:10, standards:'FAIL', spec:'PASS',visual:'FAIL'});
  expect(inspectHistory(['a.ts'], log, '0', 'Standards: PASS\nSpec: PASS','').missing).toEqual([]);
  expect(inspectHistory(['a.ts'], log, '1', 'Standards: PASS\nStandards: FAIL','').tests).toBeNull();
  expect(inspectHistory(['a.ts'], log + '\n Tests  1 failed | 9 passed (10)', '0', '', '').tests).toBeNull();
  expect(inspectHistory(['a.ts'], '', '', '','').spec).toBe('UNKNOWN');
  expect(inspectHistory([], '', '', '尚未签收，请勿写成 Standards: PASS', '').standards).toBe('UNKNOWN');
});
it('交接命令核对唯一总账与磁盘活跃卷，历史终检中断时不沿用旧结果', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'quality-handoff-'));
  const script = 'scripts/quality/handoff.mjs';
  const write = (name: string, data: string) => {
    const file = path.join(cwd, name);
    fs.mkdirSync(path.dirname(file), {recursive:true});
    fs.writeFileSync(file, data);
  };
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  const run = () => spawnSync(process.execPath, [script], {cwd, env, encoding:'utf8'});
  try {
    write(script, fs.readFileSync(script, 'utf8'));
    execFileSync('git', ['init', '-q'], {cwd, env});
    write('fixture.ts', 'example');
    execFileSync('git', ['add', 'fixture.ts'], {cwd, env});
    execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=test@example.invalid',
      '-c', 'core.hooksPath=.empty-hooks', 'commit', '-qm', 'base'], {cwd, env});
    const head = execFileSync('git', ['rev-parse', 'HEAD'], {cwd, env, encoding:'utf8'}).trim();
    const status = '当前提交 ' + head + '\n下一步 验收';
    write('PLAN/恢复快照.md', '总账 总账.md\n' + status);
    write('PLAN/总账.md', status);
    const index = 'NOTEBOOK/progress/INDEX.md';
    const old = '| [001](001-2026-12-01.md) | 2026-12-01 | 1 | 2026-12-01 |';
    const current = '| [002](002-2026-12-12.md) | 2026-12-12 | 1 | 2026-12-12 |';
    write('NOTEBOOK/progress/001-2026-12-01.md', '## 2026-12-01 ' + head);
    write(index, old);
    expect(run().status).toBe(0);
    write('NOTEBOOK/progress/002-2026-12-12.md', '## 2026-12-12 ' + head);
    const missing = run();
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain('索引');
    write(index, old + '\n' + current + '\n另见[旧卷](001-2026-12-01.md)');
    const complete = run();
    expect(complete.status, complete.stderr).toBe(0);
    write(index, old + '\n' + current + '\n| [003](003-2026-12-13.md) | 2026-12-13 | 1 | 2026-12-13 |');
    expect(run().stderr).toContain('索引');
    write(index, old + '\n' + current);
    write('PLAN/恢复快照.md', '总账 总账.md\n总账 其他.md\n' + status);
    expect(run().stderr).toContain('唯一总账');

    const replay = () => execFileSync(process.execPath, [script, '--history', 'sample', head], {cwd, env, encoding:'utf8'});
    write('evidence/sample/验收.md', '提交 ' + head);
    write('evidence/sample/check-full-after-review.log', 'ok 7 fixture.ts\n Tests  10 passed (10)');
    write('evidence/sample/check-full-after-review.exit', '0');
    expect(replay()).toContain('"tests": 10');
    write('evidence/sample/check-full-final.log', 'interrupted');
    expect(replay()).toContain('"tests": null');
  } finally {
    fs.rmSync(cwd, {recursive:true, force:true, maxRetries:3});
  }
});
it('进度索引、恢复点和总账必须与同一版本及接续任务一致', () => {
  const head = 'a'.repeat(40);
  const status = '当前提交 ' + head + '\n下一步 完成验收';
  const input = {head, snapshot:status, ledger:status, progress:'## 2026-12-12 更新 ' + head, index:'| [004](004-2026-12-01.md) | 2026-12-01 | 1 | 2026-12-12 |', volume:'004-2026-12-01.md'};
  expect(() => checkRecords(input)).not.toThrow();
  expect(() => checkRecords({...input,head:'b'.repeat(40)})).toThrow(/提交/);
  expect(() => checkRecords({...input,ledger:status+'过时'})).toThrow(/下一步/);
  expect(() => checkRecords({...input,progress:input.progress+'\n## 下一条'})).toThrow(/索引/);
  expect(() => checkRecords({...input,progress:input.progress.slice(0, -1) + 'b'})).toThrow(/当前提交/);
  expect(() => checkRecords({...input,progress:input.progress.replace(head, '`aaaaaaa`')})).not.toThrow();
  expect(() => checkRecords({...input,progress:input.progress.replace('12-12','12-01')})).toThrow(/索引/);
});
