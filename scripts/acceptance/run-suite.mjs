import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { assertBuiltDesktop, desktopHashes, revision, safeDirectory } from '../quality/engine.mjs';
import { excluded, isRunId, runScenario } from './suite-runtime.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const themes = ['light', 'dark'];

function readEngine(dir, initial, expectedRun) {
  const file = path.join(dir, 'engine.json');
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.nlink !== 1 || fs.realpathSync(file) !== file) throw new Error('工程回执无效');
  const data = fs.readFileSync(file);
  const engine = JSON.parse(data);
  if (engine.version !== 1 || !isRunId(engine.run) || (expectedRun && engine.run !== expectedRun) ||
      Object.keys(initial).some(key => engine[key] !== initial[key]) ||
      engine.passed !== true || engine.partial !== false || engine.error) throw new Error('当前版本的工程回执不匹配或未通过');
  assertBuiltDesktop(root, engine);
  return { engineRun: engine.run, engineSha256: createHash('sha256').update(data).digest('hex') };
}

async function main(args) {
  let timeoutMs, engineRun, update = false;
  for (let i = 0; i < args.length; i += 2) {
    const value = args[i + 1];
    const ms = Number(value);
    if (args[i] === '--scenario' && value === 'update' && !update) update = true;
    else if (args[i] === '--engine-run' && !engineRun && isRunId(value)) engineRun = value;
    else if (args[i] === '--timeout-ms' && !timeoutMs && /^\d+$/.test(value) && ms > 0 && ms <= 150000) timeoutMs = ms;
    else throw new Error('用法：node scripts/acceptance/run-suite.mjs [--scenario update] [--timeout-ms 1..150000] [--engine-run 候选全检编号]');
  }
  timeoutMs ??= 150000;
  const initial = revision(root);
  if (initial.clean && engineRun) throw new Error('干净提交只允许绑定当前工程回执');
  const run = randomUUID();
  const base = ['evidence', 'quality', 'candidates', run];
  const dir = safeDirectory(root, base);
  const target = initial.clean ? safeDirectory(root, ['evidence', 'quality', initial.head]) : dir;
  const filename = update ? 'update-acceptance.json' : 'acceptance.json';
  const report = { engineRun,
    version: 1, ...initial, candidate: !initial.clean, engineBound: false, run, scope: update ? 'isolated-update' : 'local-desktop',
    startedAt: new Date().toISOString(), passed: false, partial: true, skipped: update ? 1 : themes.length,
    failed: 0, residuals: [], runs: [], excluded: update
      ? [...excluded.filter(s => s.name !== 'update'), { name: 'message-actions', reason: '另验连续消息' }]
      : excluded,
  };
  function save() {
    for (const folder of new Set([dir, target])) {
      const temp = path.join(folder, run + '.tmp');
      fs.writeFileSync(temp, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
      fs.renameSync(temp, path.join(folder, filename));
    }
  }
  // 每次都有唯一的证据目录，正式入口只指向最近一次，启动后中断也失效。
  save();
  try {
    if (update && ('UPDATE_ACCEPT_RECOVERY_ONLY' in process.env || 'JSLL_ACCEPTANCE_APP' in process.env))
      throw new Error('不允许跳段或使用外部应用');
    if (update && !initial.clean && !engineRun) throw new Error('更新专项必须绑定全检');
    report.desktop = desktopHashes(root);
    const engineDir = initial.clean ? target : engineRun && path.join(path.dirname(dir), engineRun);
    if (engineDir) {
      Object.assign(report, readEngine(engineDir, initial, engineRun), { engineBound: true });
      save();
      console.log('[accept:suite] 已绑定全检', report.engineRun);
    } else console.log('[accept:suite] 候选未绑定工程回执，仅预跑，不能签收');
    for (const theme of update ? ['sequence'] : themes) {
      const name = update ? 'update' : 'message-actions';
      const parts = [...base, name, theme];
      const folder = safeDirectory(root, parts);
      const item = await runScenario({ root, name, theme, folder, packet: parts.slice(1).join('/'), timeoutMs });
      report.runs.push(item);
      report.skipped--;
      report.residuals.push(...item.residuals);
      if (!item.passed) throw new Error(theme + ' 场景失败，' + item.error);
    }
    if (JSON.stringify(revision(root)) !== JSON.stringify(initial)) throw new Error('验收期间代码或版本发生变化');
    assertBuiltDesktop(root, report);
    if (engineDir && readEngine(engineDir, initial, report.engineRun).engineSha256 !== report.engineSha256) {
      throw new Error('工程回执发生变化');
    }
    report.passed = true;
    report.partial = false;
  } catch (error) {
    report.failed++;
    report.error = error.message;
    throw error;
  } finally {
    report.finishedAt = new Date().toISOString();
    save();
    console.log('[accept:suite] ' + path.join(dir, filename));
  }
}

main(process.argv.slice(2)).catch(error => {
  process.exitCode = 1;
  console.error('[accept:suite]', error.message);
});
