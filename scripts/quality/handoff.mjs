import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(script),'../..');
const git = (...args) => execFileSync('git', ['--no-replace-objects', ...args], { cwd:root, encoding:'utf8' });

function read(relative, optional = false) {
  let location = root;
  for (const part of relative.split('/')) {
    if (!part || part === '..' || part.includes('\\') || part.includes(':')) throw new Error('非法记录路径');
    location = path.join(location, part);
    const stat = fs.lstatSync(location, {throwIfNoEntry:false});
    if (!stat && optional) return undefined;
    if (!stat || stat.isSymbolicLink()) throw new Error('记录缺失或经过链接 ' + relative);
  }
  return fs.readFileSync(location,'utf8');
}

// 只复盘旧日志，不生成签收文件。缺失和冲突都不能推断为通过。
export function inspectHistory(files, log = '', exit = '', review = '', summary = '') {
  const decision = (text, axis) => {
    const matches = [...text.matchAll(new RegExp('\\b' + axis + '[:： ]+\\s*(PASS|FAIL)\\b','g'))];
    if (matches.some(m => m[1] === 'FAIL')) return 'FAIL';
    const verdict = new RegExp('^[ \\t]*(?:[-*] +)?(?:\\*\\*)?' + axis + '[:： \\t]+PASS\\b', 'm');
    return matches.length === 1 && verdict.test(text) ? 'PASS' : 'UNKNOWN';
  };
  const scanned = new Set([...log.matchAll(/^ok +(?:LF +ok +)?\d+ (.+)$/gm)].map(m => m[1]));
  const totals = log.match(/^[ \t]*Tests[ \t]+.+$/gm) ?? [];
  const counts = totals.length === 1 && totals[0].trim().match(/^Tests +(\d+) passed \((\d+)\)$/);
  return {
    missing: files.filter(f => !scanned.has(f)),
    tests: exit.trim() === '0' && counts && counts[1] === counts[2] && Number(counts[1]) > 0 ? Number(counts[1]) : null,
    standards:decision(review,'Standards'), spec:decision(review,'Spec'), visual:decision(summary,'Visual')
  };
}

function replay(packet, ref) {
  if (!/^[\w-]+$/.test(packet) || !/^[a-f0-9]{7,40}$/.test(ref)) throw new Error('请指定批次目录名与提交号');
  const commit = git('rev-parse','--verify',ref+'^{commit}').trim();
  const files = git('diff-tree','--root','--no-commit-id','--diff-filter=ACMRT','--name-only','-z','-r',commit).split('\0').filter(Boolean);
  if (!files.length) throw new Error('未取得提交文件清单');
  const input = file => read('evidence/'+packet+'/'+file, true);
  const log = input('check-full-final.log');
  const exit = input('check-full-final.exit');
  // 终检写出任一文件后，即使中断也不能回退到较早的成功记录。
  const useEarlier = log === undefined && exit === undefined;
  const summary = input('验收.md') ?? '';
  const commitMentioned = summary.split(/\r?\n/).some(line => /提交/.test(line) && mentionsCommit(line,commit));
  if (!commitMentioned) {
    console.warn('验收摘要未注明目标提交，请人工核对批次归属');
  }
  const report = inspectHistory(files, useEarlier ? input('check-full-after-review.log') : log,
    useEarlier ? input('check-full-after-review.exit') : exit, input('review-findings.md'), summary);
  console.log(JSON.stringify({packet,commit,commitMentioned,...report},null,2));
  console.log('历史线索，仅供复查。missing 列出日志未证明编码检查的文件，含非文本文件。');
}

function mentionsCommit(text, head) {
  return text.match(/\b[a-f0-9]{7,40}\b/g)?.some(ref => head.startsWith(ref)) ?? false;
}

export function checkRecords({head,snapshot,ledger,progress,index,volume}) {
  const field = (doc,key) => {
    const rows = doc.split(/\r?\n/).filter(s => s.startsWith(key+' '));
    if (rows.length !== 1 || !rows[0].slice(key.length).trim()) throw new Error('缺失或重复字段 '+key);
    return rows[0].slice(key.length).trim();
  };
  if (!/^[a-f0-9]{40}$/.test(head) || [snapshot,ledger].some(s => field(s,'当前提交') !== head)) {
    throw new Error('恢复快照或总账的提交已过期');
  }
  if (field(snapshot,'下一步') !== field(ledger,'下一步')) throw new Error('下一步不一致');
  const headings = progress.match(/^#{2,3} .+$/gm) ?? [];
  const rows = [...index.matchAll(/^[ \t]*\|[ \t]*\[(\d{3})\]\((\d{3}-\d{4}-\d\d-\d\d\.md)\)[ \t]*\|.+$/gm)];
  const row = rows.filter(m => m[1] === volume.slice(0,3));
  if (row.length !== 1 || row[0][2] !== volume || rows.map(m => m[2]).sort().at(-1) !== volume) {
    throw new Error('进度索引与磁盘中的活跃卷不一致');
  }
  const last = headings.at(-1) ?? '';
  const date = last.match(/\d{4}-\d{2}-\d{2}/)?.[0];
  const cells = row[0][0].split('|');
  if (Number(cells[3]) !== headings.length || !date || !cells.slice(4).join('|').includes(date)) {
    throw new Error('进度索引与活跃卷条目数或日期不一致');
  }
  if (!mentionsCommit(last,head)) throw new Error('进度末条未记录当前提交');
}

function main(args) {
  if (args.length === 3 && args[0] === '--history') return replay(args[1],args[2]);
  if (args.length) throw new Error('用法：check:handoff [--history 批次 提交]');
  const snapshot = read('PLAN/恢复快照.md');
  const ledgers = [...snapshot.matchAll(/^总账 (.+)$/gm)];
  const name = ledgers[0]?.[1];
  if (ledgers.length !== 1 || !name.endsWith('.md') || name.includes('/')) throw new Error('请在恢复快照指定唯一总账文件名');
  const index = read('NOTEBOOK/progress/INDEX.md');
  const volume = fs.readdirSync(path.join(root, 'NOTEBOOK/progress'))
    .filter(name => /^\d{3}-\d{4}-\d\d-\d\d\.md$/.test(name)).sort().at(-1);
  if (!volume) throw new Error('未找到进度活跃卷');
  checkRecords({head:git('rev-parse','HEAD').trim(), snapshot, ledger:read('PLAN/'+name), index,volume,
    progress:read('NOTEBOOK/progress/'+volume)});
  console.log('交接核对通过：当前提交、下一步、进度卷与索引一致。未检查产品验收结论。');
}

if (process.argv[1] && path.resolve(process.argv[1]) === script) {
  try { main(process.argv.slice(2)); } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
