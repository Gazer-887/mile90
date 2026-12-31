// 默认查工作树变更。--all 查全仓，--staged 查索引，也可传文件路径或 --list <清单>。
import { isUtf8 } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.icns',
  '.exe', '.dll', '.node', '.asar', '.zip', '.gz', '.tar',
  '.db', '.db-wal', '.db-shm', '.sqlite', '.pdf', '.woff', '.woff2',
  '.ttf', '.otf', '.mp3', '.mp4', '.wav', '.ogg', '.webm',
  '.docx', '.xlsx', '.pptx',
]);

function git(...args) {
  return execFileSync('git', ['--no-replace-objects', ...args], { stdio: 'pipe', maxBuffer: 128 * 1024 * 1024 });
}

function gitFields(...args) {
  const data = git(...args);
  if (!data.length) return [];
  if (!isUtf8(data) || data.at(-1) !== 0) throw new Error('Git 文件清单格式错误');
  return data.toString().slice(0, -1).split('\0');
}

function workingFile(file) {
  const relative = path.relative(process.cwd(), path.resolve(file));
  const parts = relative.split(path.sep);
  if (parts[0] === '..' || path.isAbsolute(relative)) {
    throw new Error('路径超出工作目录 ' + file);
  }
  let current = process.cwd();
  let stat;
  for (const part of parts) {
    current = path.join(current, part);
    stat = fs.lstatSync(current);
    if (stat.isSymbolicLink()) throw new Error('拒绝跟随链接 ' + file);
  }
  if (!stat.isFile()) throw new Error('需要普通文件 ' + file);
  return current;
}

// 用同一次 diff 取得路径和对象 ID，避免部分暂存或之后的工作树编辑改变检查内容。
function stagedTargets() {
  const fields = gitFields('diff', '--cached', '--raw', '-z', '--no-abbrev', '--no-renames');
  const files = new Map();
  let deleted = 0;
  for (let i = 0; i < fields.length; i += 2) {
    const [, mode, , oid, status] = fields[i].split(' ');
    const file = fields[i + 1];
    if (!file) throw new Error('暂存清单不完整');
    if (status === 'D') deleted++;
    else if (['A', 'M', 'T'].includes(status) && ['100644', '100755'].includes(mode)) {
      files.set(file, oid);
    } else throw new Error('暂存项冲突或不是普通文件 ' + file);
  }
  return { files, deleted, incremental: true };
}

function workingTargets(all) {
  const files = new Map();
  const deleted = new Set();
  // 关闭改名配对，旧路径作为删除，新路径作为新增，无需拆分文件名。
  for (const entry of gitFields('status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all')) {
    const code = entry.slice(0, 2);
    const file = entry.slice(3);
    if (!file || code.includes('U') || code === 'AA' || code === 'DD') {
      throw new Error('Git 文件状态异常 ' + entry);
    }
    if (code.includes('D')) deleted.add(file);
    else files.set(file, null);
  }
  const clean = !all && !files.size && !deleted.size;
  if (all || clean) {
    const inventory = gitFields('ls-files', '-z', '--cached', '--others', '--exclude-standard');
    if (!inventory.length) throw new Error('Git 文件清单为空');
    if (all) {
      for (const file of inventory) if (!deleted.has(file)) files.set(file, null);
    }
  }
  return { files, deleted: deleted.size, incremental: !all, clean };
}

function collectTargets(args) {
  const [flag, value] = args;
  if (!args.length || (args.length === 1 && ['--all', '--staged'].includes(flag))) {
    if (git('rev-parse', '--show-prefix').toString() !== '\n') {
      throw new Error('请在仓库根目录运行');
    }
    return flag === '--staged' ? stagedTargets() : workingTargets(flag === '--all');
  }
  let paths = args;
  if (flag === '--list' && args.length === 2 && !value.startsWith('-')) {
    const list = fs.readFileSync(workingFile(value));
    if (!isUtf8(list)) throw new Error('清单不是 UTF-8');
    paths = list.toString().replace(/^\ufeff/, '').split(/\r?\n/).filter((s) => s.trim());
  } else if (flag === '--') paths = args.slice(1);
  else if (args.some((arg) => arg.startsWith('-'))) throw new Error('未知参数或参数组合错误');
  return { files: new Map(paths.map((file) => [file, null])), deleted: 0 };
}

function inspectBuffer(buf, allowCmdCrlf) {
  const bom = (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf)
    || (buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff);
  const crlf = !allowCmdCrlf && buf.includes('\r\n');
  const ctrl = buf.some((b, i) => (b < 0x20 || b === 0x7f) && b !== 0x0a && b !== 0x09
    && !(allowCmdCrlf && b === 0x0d && buf[i + 1] === 0x0a));
  return { BOM: bom, CRLF: crlf, CTRL: ctrl, UTF8: !isUtf8(buf) };
}

function check({ files, deleted, incremental, clean }) {
  const errors = { BOM: 0, CRLF: 0, CTRL: 0, UTF8: 0 };
  let binary = 0;
  for (const [file, oid] of files) {
    const ext = path.extname(file).toLowerCase();
    const abs = oid ? null : workingFile(file);
    if (BINARY_EXTENSIONS.has(ext)) {
      binary++;
      continue;
    }
    const buf = oid ? git('cat-file', 'blob', oid) : fs.readFileSync(abs);
    const allowCmdCrlf = !oid && ext === '.cmd'
      && gitFields('check-attr', '-z', 'eol', '--', file)[2] === 'crlf';
    const result = inspectBuffer(buf, allowCmdCrlf);
    const issues = Object.keys(result).filter((name) => result[name]);
    for (const issue of issues) errors[issue]++;
    console.log(issues.join(' ') || 'ok', buf.length, file);
  }
  const count = files.size - binary;
  if (!count) {
    if (!incremental || (!clean && !deleted && !binary)) throw new Error('没有可检查的文本文件');
    console.log('SKIP', clean ? '工作树无变更' : '仅删除或二进制变更');
  }
  const metrics = { FILES: count, ...errors, BINARY: binary, DELETED: deleted };
  console.log(Object.entries(metrics).map(([name, n]) => name + '=' + n).join(' '));
  if (Object.values(errors).some(Boolean)) process.exitCode = 1;
}

try {
  check(collectTargets(process.argv.slice(2)));
} catch (error) {
  console.error('编码检查失败', error.message);
  process.exitCode = 1;
}
