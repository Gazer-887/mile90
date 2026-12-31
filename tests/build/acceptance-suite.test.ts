import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

// 夹具只替换桌面场景，调度、构建核验、子进程、端口探测、落盘和 SQLite 都走真实入口。
const scenario = String.raw`
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
const { JSL_ACCEPTANCE_PACKET: packet, JSL_THEME: theme } = process.env;
assert.ok(process.argv.includes('--suite'));
assert.equal(process.env.JSLL_ACCEPTANCE_APP, undefined);
assert.equal(process.env.JIUSHILILU_DATA_DIR, undefined);
assert.equal(process.env.JSLL_VAULT_FILE, undefined);
const dir = path.join('evidence',packet);
const tmp = os.tmpdir();
fs.appendFileSync('evidence/launched', tmp+'\n');
const listen = async () => {
  const server = net.createServer();
  await new Promise(r => server.listen(0,'127.0.0.1',r));
  return server;
};
const servers = [await listen(), await listen()];
const ports = servers.map(server=>server.address().port);
for (const server of servers) await new Promise(r=>server.close(r));
process.send({pid:process.pid, ports});
const storage = path.join(tmp,'data','storage');
fs.mkdirSync(storage,{recursive:true});
const db = new DatabaseSync(path.join(storage,'jiushililu.db'));
db.exec("CREATE TABLE turns (id, session_id, seq, status); INSERT INTO turns VALUES ('a','s',1,'completed'),('b','s',2,'completed')");
db.exec("CREATE TABLE messages (turn_id, session_id, seq, role, content); INSERT INTO messages VALUES ('a','s',1,'user','你好'),('a','s',2,'assistant','这是第一条回复。'),('b','s',3,'user','请继续'),('b','s',4,'assistant','这是第二条回复。')");
const report = {packet,theme,partial:false,passed:true,failed:0,skipped:0,sessionId:'s',turns:2,consoleErrors:0,
  results:['准备供应商与会话','同一会话连续两轮收发','回复下方出现操作条','操作条带时间戳','点赞写入并反映在界面','再点一次撤销点赞','操作条提供分叉入口','分叉生成新会话','分叉会话带血缘且内容复制到锚点'].map(name=>({name,ok:true,detail:''}))};
MUTATE
db.close();
fs.writeFileSync(path.join(dir,'result.json'),JSON.stringify(report));
`;

function fixture(mutation = '') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'suite-'));
  roots.push(root);
  const write = (rel: string, data: string | Buffer) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), data);
  };
  for (const name of ['main/index.js', 'preload/index.cjs', 'renderer/index.html', 'renderer/assets/a.js']) {
    write('out/' + name, name);
  }
  const entry = 'scripts/acceptance/run-suite.mjs';
  for (const file of [entry, 'scripts/acceptance/suite-runtime.mjs', 'scripts/quality/engine.mjs']) {
    write(file, fs.readFileSync(file));
  }
  write('scripts/acceptance/message-actions-acceptance.mjs', scenario.replace('MUTATE', mutation));
  write('.gitignore', '/evidence/\n/out/\n');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('-c', 'core.autocrlf=false', 'add', '--', 'scripts', '.gitignore');
  const tree = git('write-tree');
  const head = git('-c', 'user.name=fixture', '-c', 'user.email=test@example.invalid', 'commit-tree', tree, '-m', 'fixture');
  git('update-ref', 'HEAD', head);
  write('candidate', 'dirty');
  const cli = (...args: string[]) => {
    const result = spawnSync(process.execPath, [entry, ...args], {
      cwd: root, encoding: 'utf8', timeout: 20000, windowsHide: true,
      env: { ...process.env, JSLL_ACCEPTANCE_APP: 'forbidden', JIUSHILILU_DATA_DIR: 'forbidden', JSLL_VAULT_FILE: 'forbidden' },
    });
    expect(result.error).toBeUndefined();
    return result;
  };
  const read = (name: string) => fs.readFileSync(path.join(root, name), 'utf8');
  function run(...args: string[]) {
    const result = cli(...args);
    const dirs = fs.readdirSync(path.join(root, 'evidence/quality/candidates'));
    expect(dirs, result.stderr).toHaveLength(1);
    const receipt = JSON.parse(read('evidence/quality/candidates/' + dirs[0] + '/acceptance.json'));
    return { result, receipt };
  }
  return { root, run, cli, read, write, head, tree, git };
}

describe('隔离桌面验收调度', () => {
  it('浅深两轮各用独立临时根，回执如实限定覆盖，候选无法进入正式目录', () => {
    const { run, root, read, head, tree } = fixture();
    const { result, receipt } = run();
    expect(result.status, result.stderr).toBe(0);
    const printed = (result.stdout.trim().split(/\r?\n/).at(-1) ?? '').replace('[accept:suite] ', '');
    expect(path.basename(printed)).toBe('acceptance.json');
    expect(fs.existsSync(printed)).toBe(true);
    expect(receipt).toMatchObject({ head, tree, candidate: true, engineBound: false, passed: true, partial: false,
      scope: 'local-desktop', failed: 0, skipped: 0, residuals: [] });
    expect(result.stdout).toContain('仅预跑');
    expect(receipt.runs).toMatchObject(['light', 'dark'].map(theme => ({
      theme, passed: true, turns: 2, checks: 9, exitCode: 0, database: { integrity: 'ok', foreignKeys: 0 },
    })));
    const entries = fs.readdirSync('scripts/acceptance').filter(name => name.endsWith('-acceptance.mjs'));
    expect(entries).toContain('message-actions-acceptance.mjs');
    expect(receipt.excluded.map((item: {name: string}) => item.name + '-acceptance.mjs').sort())
      .toEqual(entries.filter(name => name !== 'message-actions-acceptance.mjs').sort());
    expect(fs.existsSync(path.join(root, 'evidence/quality', head))).toBe(false);
    const launched = read('evidence/launched').trim().split('\n');
    expect(new Set(launched).size).toBe(2);
    for (const tmp of launched) expect(fs.existsSync(tmp)).toBe(false);
  });

  it.each([
    ['无结果', 'process.exit(0)'],
    ['空清单', 'report.results=[]'],
    ['重复检查', 'report.results[2]=report.results[0]'],
    ['部分', 'report.partial=true'],
    ['跳过', 'report.skipped=1'],
    ['单项失败', 'report.results[1].ok=false'],
    ['控制台异常', 'report.consoleErrors=1'],
    ['退出异常', 'process.exitCode=3'],
    ['错会话', "db.exec(\"UPDATE messages SET session_id='z' WHERE turn_id='b'\")"],
    ['错误主题', "report.theme='dark'"],
    ['仅跑浅色', "if(theme==='dark') process.exit(0)"],
  ])('拦截%s，失败结果不能冒充完整实机验收', (_name, mutation) => {
    const { run, read } = fixture(mutation);
    const { result, receipt } = run();
    expect(read('evidence/launched').trim()).toBeTruthy();
    expect(result.status).toBe(1);
    expect(receipt.passed).toBe(false);
    expect(receipt.failed).toBeGreaterThan(0);
    expect(receipt.runs.some((r: { passed: boolean }) => !r.passed)).toBe(true);
  });

  it('两处监听不能用同一个端口重复计数', () => {
    const { run, write } = fixture();
    write('scripts/acceptance/message-actions-acceptance.mjs',
      scenario.replace('MUTATE', '').replace('pid:process.pid, ports', 'pid:process.pid, ports:[ports[0], ports[0]]'));
    const { result, receipt } = run();
    expect(result.status).toBe(1);
    expect(receipt.runs[0].error).toContain('端口');
    expect(receipt.skipped).toBe(1);
  });

  it('拒绝非法调度参数和脱离调度的场景参数，不启动桌面或写回执', () => {
    const { root, cli, write } = fixture();
    for (const args of [['--timeout-ms', '0'], ['--timeout-ms', '150001'], ['--engine-run', '../bad'], ['--unknown']]) {
      expect(cli(...args).status).toBe(1);
    }
    const entry = 'scripts/acceptance/message-actions-acceptance.mjs';
    write(entry, fs.readFileSync(entry));
    write('node_modules/electron/index.js', "throw Error('不应加载 Electron')");
    for (const [args, theme] of [[['--suite'], 'light'], [['--unknown'], 'dark'], [[], 'invalid']] as const) {
      const result = spawnSync(process.execPath, [entry, ...args], {
        cwd: root, encoding: 'utf8', env: { ...process.env, JSL_THEME: theme }, windowsHide: true,
      });
      expect(result.status, result.stderr).toBe(2);
      expect(result.stderr).toContain('场景参数');
    }
    expect(fs.existsSync(path.join(root, 'evidence'))).toBe(false);
  });

  it('更新场景须绑定全检，未启动也记录本轮失败，拒绝重复选项', () => {
    const { root, cli, read } = fixture();
    const run = randomUUID();
    const args = ['--scenario', 'update'];
    const base = 'evidence/quality/candidates/';
    // 不带外部应用开关，才能走到绑定判断本身。
    const clean = (...list: string[]) => spawnSync(process.execPath, ['scripts/acceptance/run-suite.mjs', ...list], {
      cwd: root, encoding: 'utf8', timeout: 20000, windowsHide: true,
      env: { ...process.env, JIUSHILILU_DATA_DIR: 'forbidden', JSLL_VAULT_FILE: 'forbidden' },
    });
    const receipts = () => fs.readdirSync(path.join(root, base))
      .map(id => JSON.parse(read(base + id + '/update-acceptance.json')));
    // 参数错误在落盘前就拒绝。
    expect(cli(...args, ...args).status).toBe(1);
    expect(fs.existsSync(path.join(root, base))).toBe(false);
    expect(cli(...args, '--engine-run', run).stderr).toContain('不允许跳段或使用外部应用');
    const unbound = clean(...args);
    expect(unbound.status).toBe(1);
    expect(unbound.stderr).toContain('更新专项必须绑定全检');
    const missing = clean(...args, '--engine-run', run);
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain('工程回执');
    const all = receipts();
    expect(all).toHaveLength(3);
    expect(all.filter(item => item.engineRun === undefined).map(item => item.error))
      .toEqual(['更新专项必须绑定全检']);
    expect(all.filter(item => item.engineRun === run).map(item => item.error).sort())
      .toEqual(['不允许跳段或使用外部应用', '工程回执无效'].sort());
    expect(all.every(item => item.passed === false && item.partial === true && item.engineBound === false)).toBe(true);
    for (const id of fs.readdirSync(path.join(root, base))) {
      expect(fs.existsSync(path.join(root, base, id, 'acceptance.json'))).toBe(false);
    }
    expect(fs.existsSync(path.join(root, 'evidence/launched'))).toBe(false);
    // 控制台末行必须指向实际写入的那份回执，不能指到不存在的同名文件。
    const printed = (unbound.stdout.trim().split(/\r?\n/).at(-1) ?? '').replace('[accept:suite] ', '');
    expect(path.basename(printed)).toBe('update-acceptance.json');
    expect(fs.existsSync(printed)).toBe(true);
  });

  it('候选绑定本轮工程回执，拒绝旧构建、索引漂移和跨次重放', async () => {
    const { root, cli, write, read, git } = fixture();
    const enginePath = '../../scripts/quality/engine.mjs';
    const { revision, desktopHashes } = await import(enginePath);
    const run = randomUUID();
    const file = 'evidence/quality/candidates/' + run + '/engine.json';
    const engine = { version: 1, ...revision(root), run, passed: true, partial: false, desktop: desktopHashes(root) };
    const bytes = JSON.stringify(engine);
    const launch = () => cli('--engine-run', run);
    write(file, JSON.stringify({ ...engine, run: randomUUID() }));
    expect(launch().stderr).toContain('工程回执');
    write(file, bytes);
    write('out/renderer/assets/a.js', 'stale');
    expect(launch().stderr).toContain('构建产物已变化');
    write('out/renderer/assets/a.js', 'renderer/assets/a.js');
    git('add', 'candidate');
    expect(launch().stderr).toContain('工程回执');
    expect(fs.existsSync(path.join(root, 'evidence/launched'))).toBe(false);
    git('reset', '--quiet', 'HEAD', '--', 'candidate');
    const result = launch();
    expect(result.status, result.stderr).toBe(0);
    const dir = 'evidence/quality/candidates/';
    const receipts = fs.readdirSync(path.join(root, dir)).filter(name => name !== run)
      .map(name => JSON.parse(read(dir + name + '/acceptance.json')));
    expect(receipts.filter(item => item.passed)).toEqual([expect.objectContaining({
      candidate: true, engineBound: true, engineRun: run, engineSha256: createHash('sha256').update(bytes).digest('hex'),
    })]);
    expect(read('evidence/launched').trim().split('\n')).toHaveLength(2);
  });

  it('实际探测残留监听端口，不关闭其他进程的资源', async () => {
    const server = net.createServer();
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const addr = server.address() as net.AddressInfo;
      const { run } = fixture('process.send({pid:process.pid, ports:[' + addr.port + ']})');
      const { result, receipt } = run();
      expect(result.status).toBe(1);
      expect(receipt.residuals).toContain('port:' + addr.port);
      expect(server.listening).toBe(true);
    } finally { server.close(); }
  });

  it('超时关闭本次子进程，保留原因，停止后续场景', () => {
    const { run, read } = fixture('setInterval(()=>{},1000)');
    const { result, receipt } = run('--timeout-ms', '1500');
    expect(result.status).toBe(1);
    expect(receipt.runs).toMatchObject([{ timedOut: true, passed: false }]);
    expect(receipt.partial).toBe(true);
    expect(receipt.skipped).toBe(1);
    expect(fs.existsSync(read('evidence/launched').trim())).toBe(false);
  });

  it('正式运行拒绝旧构建，重试先撤销上次绿灯并保留历史回执', async () => {
    const { root, cli, write, read, head, tree } = fixture();
    const enginePath = '../../scripts/quality/engine.mjs';
    const { desktopHashes, revision } = await import(enginePath);
    fs.unlinkSync(path.join(root, 'candidate'));
    const base = 'evidence/quality/' + head;
    const engine = { version: 1, ...revision(root), run: randomUUID(), passed: true, partial: false, desktop: desktopHashes(root) };
    write(base + '/engine.json', JSON.stringify(engine));
    expect(cli('--engine-run', engine.run).stderr).toContain('干净提交');
    write('out/main/index.js', 'stale');
    expect(cli().status).toBe(1);
    expect(fs.existsSync(path.join(root, 'evidence/launched'))).toBe(false);
    write('out/main/index.js', 'main/index.js');
    const successful = cli();
    expect(successful.status, successful.stderr).toBe(0);
    const original = read(base + '/acceptance.json');
    expect(JSON.parse(original)).toMatchObject({ candidate: false, passed: true, engineBound: true, engineRun: engine.run, head, tree });
    write('out/main/index.js', 'stale');
    expect(cli().status).toBe(1);
    expect(JSON.parse(read(base + '/acceptance.json')).passed).toBe(false);
    expect(read('evidence/quality/candidates/' + JSON.parse(original).run + '/acceptance.json')).toBe(original);
    expect(read('evidence/launched').trim().split('\n')).toHaveLength(2);
  });
});
