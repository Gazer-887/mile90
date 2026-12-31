import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const script = path.resolve('scripts/check-bom.mjs');
let cwd: string;
let env: NodeJS.ProcessEnv;

function git(...args: string[]) {
  execFileSync('git', args, { cwd, env, stdio: 'pipe' });
}

function write(file: string, data: string | Buffer) {
  const target = path.join(cwd, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, data);
}

function check(status: number, ...args: string[]) {
  const result = spawnSync(process.execPath, [script, ...args], { cwd, env, encoding: 'utf8' });
  const output = result.stdout + result.stderr;
  expect(result.error).toBeUndefined();
  expect(result.status, output).toBe(status);
  return output;
}

function commit(...files: string[]) {
  git('add', '--', ...files);
  git('-c', 'user.name=fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
}

beforeEach(() => {
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'encoding-'));
  env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: path.join(cwd, '.git', 'empty-global'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CEILING_DIRECTORIES: path.dirname(cwd),
  };
  for (const key of ['GIT_DIR', 'GIT_INDEX_FILE', 'GIT_WORK_TREE', 'GIT_COMMON_DIR']) delete env[key];
  git('init', '-q');
  git('config', 'core.autocrlf', 'false');
});

afterEach(() => {
  fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 3 });
});

describe('编码检查命令', () => {
  it('展开未跟踪目录，保留空格、中文、改名目标并排除删除和忽略项', () => {
    write('.gitignore', 'ignored/\n');
    write('before.ts', 'before\n');
    write('obsolete.ts', 'obsolete\n');
    commit('.gitignore', 'before.ts', 'obsolete.ts');
    git('mv', 'before.ts', '改名 后.ts');
    git('rm', 'obsolete.ts');
    write('改名 后.ts', '\ufeffbefore\n');
    write('新 目录/子目录/新增.ts', 'after\r\n');
    write('ignored/bad.md', '\ufeff');
    const output = check(1);
    expect(output).toContain('改名 后.ts');
    expect(output).toContain('新 目录/子目录/新增.ts');
    expect(output).not.toContain('ignored/bad.md');
    expect(output).toContain('FILES=2 BOM=1 CRLF=1');
    expect(check(0, '--staged')).toContain('FILES=1 BOM=0');
  });

  it.each(['file.ts', '带 空格.ts'])('暂存检查读取索引，工作树修好或删掉也不能掩盖坏字节 %s', (file) => {
    write(file, '\ufeffbad\n');
    git('add', file);
    write(file, 'fixed\n');
    expect(check(0)).toContain('FILES=1 BOM=0');
    expect(check(1, '--staged')).toContain('FILES=1 BOM=1');
    fs.unlinkSync(path.join(cwd, file));
    expect(check(1, '--staged')).toContain('FILES=1 BOM=1');
    write(file, 'fixed\n');
    git('add', file);
    write(file, '\ufeffbad\n');
    expect(check(0, '--staged')).toContain('FILES=1 BOM=0');
    expect(check(1)).toContain('FILES=1 BOM=1');
  });

  it('全检包含未改动文件及未跟踪文件，遵从忽略清单', () => {
    write('.gitignore', 'ignored/\n');
    write('old.md', Buffer.from([0xc3, 0x28]));
    commit('.gitignore', 'old.md');
    write('ignored/bad.ts', '\ufeffbad');
    write('new/test.ts', 'a\0b');
    expect(check(1, '--all')).toContain('FILES=3 BOM=0 CRLF=0 CTRL=1 UTF8=1');
    expect(check(1)).toContain('FILES=1 BOM=0 CRLF=0 CTRL=1 UTF8=0');
  });

  it('本地 Git 替换引用不能遮掉暂存对象的坏字节', () => {
    delete env.GIT_NO_REPLACE_OBJECTS;
    write('bad.ts', '\ufeffbad\n');
    write('good.ts', 'ok\n');
    git('add', 'bad.ts', 'good.ts');
    git('replace', ':bad.ts', ':good.ts');
    expect(execFileSync('git', ['show', ':bad.ts'], {cwd, env, encoding:'utf8'})).toBe('ok\n');
    expect(check(1, '--staged')).toContain('FILES=2 BOM=1');
  });

  it('按工作树属性识别 cmd 的 CRLF，索引仍要求 LF，孤立回车须拦截', () => {
    write('.gitattributes', '*.cmd text eol=crlf\n');
    write('a.cmd', '@echo off\r\n');
    git('add', '.gitattributes', 'a.cmd');
    expect(check(0, '--all')).toContain('FILES=2 BOM=0 CRLF=0 CTRL=0');
    expect(check(0, '--staged')).toContain('FILES=2 BOM=0 CRLF=0 CTRL=0');
    write('a.cmd', 'a\rb\r\n');
    expect(check(1, 'a.cmd')).toContain('CTRL=1');
    write('.gitattributes', '*.cmd -text\n');
    write('a.cmd', 'bad\r\n');
    git('add', 'a.cmd');
    write('.gitattributes', '*.cmd text eol=crlf\n');
    expect(check(1, '--staged')).toContain('CRLF=1');
  });

  it('显式文件和清单都检查 UTF-8、BOM 和控制字符，缺项不会被跳过', () => {
    write('a.ts', '\ufeffa\n');
    write('b.ts', Buffer.from([0xff, 0xfe, 0x00]));
    write('c.ts', Buffer.from([0xed, 0xa0, 0x80]));
    write('list.txt', 'a.ts\r\nb.ts\r\nc.ts\r\n');
    const summary = 'FILES=3 BOM=2 CRLF=0 CTRL=1 UTF8=2';
    expect(check(1, '--list', 'list.txt')).toContain(summary);
    expect(check(1, 'a.ts', 'b.ts', 'c.ts')).toContain(summary);
    write('good.ts', 'ok\n');
    write('good.txt', 'good.ts\r\n');
    expect(check(0, '--list', path.join(cwd, 'good.txt'))).toContain('FILES=1 BOM=0');
    expect(check(1, 'good.ts', 'missing.ts')).toContain('missing.ts');
    expect(check(1, 'good.ts', 'missing.png')).toContain('missing.png');
  });

  it('空清单与无效 UTF-8 不能通过', () => {
    write('empty.txt', ' \n');
    check(1, '--list', 'empty.txt');
    write('bad.ts', Buffer.from([0xc3, 0x28]));
    expect(check(1, 'bad.ts')).toContain('UTF8=1');
  });

  it('显式清单保留文件名前导空格，不能错查无空格的同名文件', () => {
    write('a.ts', 'ok\n');
    write(' a.ts', '\ufeffbad\n');
    write('list.txt', '\ufeff a.ts\r\n');
    expect(check(1, '--list', 'list.txt')).toContain('FILES=1 BOM=1');
  });

  it('空仓、空暂存、参数错误和 Git 异常不能通过', () => {
    check(1);
    check(1, '--all');
    check(1, '--staged');
    write('empty.txt', ' \n');
    check(1, '--list');
    check(1, '--list', 'empty.txt', 'extra');
    check(1, '--unknown', 'empty.txt');
    check(1, '--staged', '--all');
    env.GIT_DIR = path.join(cwd, 'missing');
    check(1);
    check(1, '--all');
  });

  it('明确说明干净工作树、纯删除和纯二进制变更', () => {
    write('a.ts', 'ok\n');
    commit('a.ts');
    expect(check(0)).toContain('SKIP');
    write('image.png', Buffer.from([0xff, 0x00]));
    expect(check(0)).toContain('BINARY=1');
    git('add', 'image.png');
    expect(check(0, '--staged')).toContain('BINARY=1');
    commit('image.png');
    git('rm', 'a.ts');
    expect(check(0)).toContain('DELETED=1');
    expect(check(0, '--staged')).toContain('DELETED=1');
    check(1, '--all');
  });

  it('同一路径暂存删除后重建，工作树仍会检查，纯删除的索引单独报告', () => {
    write('recreated.ts', 'before\n');
    commit('recreated.ts');
    git('rm', 'recreated.ts');
    write('recreated.ts', '\ufeffafter\n');
    expect(check(1)).toContain('FILES=1 BOM=1');
    expect(check(1, '--all')).toContain('FILES=1 BOM=1');
    expect(check(0, '--staged')).toContain('DELETED=1');
  });

  it('拒绝通过目录联接或软链接读取仓外文件', () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'encoding-outside-'));
    const link = path.join(cwd, 'link');
    try {
      fs.writeFileSync(path.join(outside, 'file.ts'), 'ok\n');
      fs.symlinkSync(outside, link, 'junction');
      expect(check(1, 'link/file.ts')).toContain('link');
    } finally {
      if (fs.existsSync(link)) fs.unlinkSync(link);
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});
