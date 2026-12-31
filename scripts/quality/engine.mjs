import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(import.meta.url);
const git = (root, ...args) => execFileSync('git', ['--no-replace-objects', ...args], { cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
const digest = data => createHash('sha256').update(data).digest('hex');

// 以发布基线的文件字节为准，浅克隆也能检查。
const frozen = {
  'src/host/data-dir.ts': 'a54772a5f984829ed84306d67467234bb728eb2bf69efe29e8ce50a64132d9f3',
  'src/host/data-dir-migration.ts': '37ac2aafbf25f6cbadb002de607e5945886ad2788bb1d5bbdc08ad2cb1cc0068',
  'src/main/startup-data-dir.ts': '2bf0c2ec6cae71b5ce51fceddb3aa5f19746e0605e8a35fe5e467187d763bccc',
  'src/core/sqlite-storage.ts': '6db9f4e8c4cd259d344bbe16c167532c2a5a2daefeda1e4e1414aa1bab62eb33'
};

export function safeDirectory(root, parts) {
  let dir = path.resolve(root);
  for (const part of parts) {
    if (!/^[\w.-]+$/.test(part) || part === '.' || part === '..') throw new Error('目录名无效');
    dir = path.join(dir, part);
    if (!fs.lstatSync(dir, {throwIfNoEntry:false})) fs.mkdirSync(dir);
    if (!fs.lstatSync(dir).isDirectory()) throw new Error('拒绝重定向目录 ' + dir);
  }
  return dir;
}

function readRegular(root, name) {
  const target = path.resolve(root, name);
  if (!fs.lstatSync(target).isFile() || fs.realpathSync(target) !== path.resolve(fs.realpathSync(root), name)) {
    throw new Error('拒绝链接或特殊文件 ' + name);
  }
  return fs.readFileSync(target);
}

export function verifyFrozen(root, baseline = frozen) {
  if (!Object.keys(baseline).length) throw new Error('冻结清单为空');
  for (const [name, hash] of Object.entries(baseline)) {
    if (digest(readRegular(root, name)) !== hash) throw new Error('冻结文件变化 ' + name);
  }
}

function inventory(root) {
  const files = git(root, 'ls-files','-z','--cached','--others','--exclude-standard').split('\0').filter(Boolean);
  if (!files.length || new Set(files).size !== files.length) throw new Error('仓库清单空或冲突');
  return files.sort();
}

function hashFiles(root, files) {
  const hash = createHash('sha256');
  for (const file of files) hash.update(file).update('\0').update(digest(readRegular(root, file)));
  return hash.digest('hex');
}

export function fingerprint(root) {
  return hashFiles(root, inventory(root));
}

export function desktopHashes(root) {
  const out = path.join(root, 'out');
  if (!fs.lstatSync(out).isDirectory()) throw new Error('构建目录无效');
  const hashes = {};
  for (const [part, entry] of Object.entries({main:'index.js', preload:'index.cjs', renderer:'index.html'})) {
    const dir = path.join(out, part);
    if (!fs.lstatSync(dir).isDirectory() || !readRegular(dir,entry).length) throw new Error('构建入口无效 ' + part);
    const files = [];
    function walk(rel) {
      for (const item of fs.readdirSync(path.join(dir, rel), {withFileTypes:true})) {
        const file = path.posix.join(rel, item.name);
        if (item.isDirectory()) walk(file);
        else if (item.isFile()) files.push(file);
        else throw new Error('构建目录含链接或特殊文件 ' + file);
      }
    }
    walk('');
    hashes[part] = hashFiles(dir, files.sort());
  }
  return hashes;
}

export function assertBuiltDesktop(root, engine) {
  for (const [part, hash] of Object.entries(desktopHashes(root))) {
    if (engine.desktop?.[part] !== hash) throw new Error('构建产物已变化 ' + part);
  }
}

export function verifyTests(root, report, expected) {
  if (!expected.length) throw new Error('测试清单为空');
  const missing = new Set(expected);
  let total = 0;
  for (const file of report.testResults) {
    const name = path.relative(root, file.name).split(path.sep).join('/');
    if (!missing.delete(name)) throw new Error('额外或重复测试文件 ' + name);
    if (file.status !== 'passed' || !file.assertionResults.length) throw new Error('失败或无用例 ' + name);
    for (const result of file.assertionResults) {
      if (result.status !== 'passed') throw new Error('用例失败或跳过 ' + name + ' ' + result.fullName);
      total++;
    }
  }
  if (missing.size) throw new Error('漏跑测试 ' + [...missing].join(', '));
  if (report.success !== true || report.numTotalTests !== total || report.numPassedTests !== total ||
      report.numPendingTests !== 0 || report.numTodoTests !== 0 || report.numFailedTests !== 0) {
    throw new Error('测试汇总与明细不一致');
  }
  return {files:expected.length, total, passed:total, skipped:0};
}

export function revision(root) {
  const [head, tree] = git(root,'rev-parse','HEAD','HEAD^{tree}').trim().split(/\r?\n/);
  const clean = !git(root,'status','--porcelain','-z','-uall');
  // 部分暂存时，仅修改索引不会改变 HEAD、工作树字节或脏标记。
  const indexSha256 = digest(git(root, 'ls-files', '--stage', '-z'));
  return {head,tree,clean,indexSha256,fingerprint:fingerprint(root)};
}

function main(root) {
  const initial = revision(root);
  const run = randomUUID();
  const dir = safeDirectory(root, ['evidence','quality','candidates',run]);
  const report = {version:1, ...initial, run, startedAt:new Date().toISOString(), passed:false, partial:true, steps:[]};
  const target = initial.clean ? safeDirectory(root,['evidence','quality',initial.head]) : dir;
  // 开始即撤销上次有效结果，中断也不能沿用旧绿灯。每次记录另存于唯一运行目录。
  function save() {
    const data = JSON.stringify(report, null, 2) + '\n';
    for (const folder of new Set([dir,target])) {
      const tmp = path.join(folder, run + '.tmp');
      fs.writeFileSync(tmp,data,{flag:'wx'});
      fs.renameSync(tmp,path.join(folder,'engine.json'));
    }
  }
  function step(name, work, validate) {
    const start = Date.now();
    const record = {name,exitCode:1};
    report.steps.push(record);
    console.log('[check:full] ' + name);
    try {
      if (typeof work === 'function') work();
      else {
        const result = spawnSync(process.execPath, work, {cwd:root,stdio:'inherit'});
        if (result.error) throw result.error;
        if (result.status !== 0) {
          record.exitCode = result.status ?? 1;
          throw new Error(name + ' 失败 ' + (result.signal || record.exitCode));
        }
      }
      validate?.();
      record.exitCode = 0;
    } catch (error) {
      record.reason = error.message;
      throw error;
    } finally {
      record.durationMs = Date.now() - start;
      save();
    }
  }
  save();
  try {
    step('encoding',['scripts/check-bom.mjs','--all']);
    step('frozen',() => {
      verifyFrozen(root);
      for (const [file, hash] of Object.entries(frozen)) {
        const staged = execFileSync('git',['--no-replace-objects', 'show', ':' + file],{cwd:root});
        if (digest(staged) !== hash) throw new Error('暂存冻结文件变化 ' + file);
      }
    });
    step('models',['scripts/build/gen-model-reference.mjs','--check']);
    step('licenses',['scripts/check-open-source.mjs']);
    step('typecheck',['scripts/build/run-typecheck.mjs']);
    step('lint',['node_modules/eslint/bin/eslint.js','.','--config','eslint.config.mjs']);
    step('desktop',['scripts/build/run-electron-vite.mjs','build','--desktop-only']);
    step('cli',['scripts/build/run-cli-build.mjs']);
    report.desktop = desktopHashes(root);
    const expected = inventory(root).filter(name => /^(tests\/.*\.test\.tsx?|scripts\/probes\/.*\.test\.ts)$/.test(name));
    const json = path.join(safeDirectory(root,['.vitest']),run + '.json');
    try {
      step('test',[
        'node_modules/vitest/vitest.mjs','run','--config','vitest.config.ts',
        '--reporter=default','--reporter=json','--outputFile.json='+json,
      ], () => {
        report.tests = verifyTests(root,JSON.parse(fs.readFileSync(json,'utf8')),expected);
      });
    } finally {
      // 测试明细包含本机绝对路径，只留统计结果。
      if (fs.existsSync(json)) fs.unlinkSync(json);
    }
    assertBuiltDesktop(root, report);
    if (JSON.stringify(revision(root)) !== JSON.stringify(initial)) throw new Error('检查期间代码或版本发生变化');
    report.partial = false;
    report.passed = true;
  } catch (error) {
    report.error = error.message;
    console.error('[check:full]', error.message);
    process.exitCode = 1;
  } finally {
    report.finishedAt = new Date().toISOString();
    save();
    console.log('[check:full] ' + (initial.clean ? '提交' : '未提交候选') + '回执 ' + path.join(dir,'engine.json'));
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === script) main(path.resolve(path.dirname(script),'../..'));
