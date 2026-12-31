import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { checks, excluded, isRunId } from '../acceptance/suite-runtime.mjs';
import { fingerprint } from './engine.mjs';

const script = fileURLToPath(import.meta.url);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const nonempty = value => typeof value === 'string' && value.trim().length > 0;
const oid = value => typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
const git = (root, ...args) => execFileSync('git', ['--no-replace-objects', ...args], {
  cwd: root, encoding: 'utf8', windowsHide: true, maxBuffer: 32 * 1024 * 1024,
});

function check(ok, message) {
  if (!ok) throw new Error(message);
}

// 文件名固定，目录只使用已校验的提交、运行编号和主题。逐级拒绝联接。
function readEvidence(root, parts, name) {
  let dir = fs.realpathSync(root);
  for (const part of ['evidence', 'quality', ...parts]) {
    dir = path.join(dir, part);
    check(fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() && fs.realpathSync(dir) === dir,
      '证据目录缺失或重定向 ' + dir);
  }
  const file = path.join(dir, name + '.json');
  const info = fs.lstatSync(file, { throwIfNoEntry: false });
  check(info?.isFile() && info.nlink === 1 && info.size > 0 && info.size <= 4 * 1024 * 1024 &&
    fs.realpathSync(file) === file, name + ' 回执缺失、重定向或大小异常');
  return fs.readFileSync(file);
}

function readReceipts(root, head, tree) {
  function read(name, expected) {
    const bytes = readEvidence(root, [head], name);
    const digest = sha256(bytes);
    check(name === 'review' || digest === expected, name + ' 回执 SHA256 与主回审不一致');
    const body = JSON.parse(bytes.toString('utf8'));
    check(body?.version === 1 && body.head === head && body.tree === tree &&
      body.passed === true && body.partial === false && !body.error &&
      (!('candidate' in body) || body.candidate === false),
    name + ' 回执版本、候选或结果无效');
    if (name === 'engine' || name === 'acceptance') {
      check(isRunId(body.run) &&
        bytes.equals(readEvidence(root, ['candidates', body.run], name)), name + ' 回执与运行存档不一致');
    }
    return { body, digest };
  }
  const { body: review, digest } = read('review');
  const receipts = { review, digest };
  for (const name of ['engine', 'acceptance', 'independent', 'mutation', 'visual']) {
    receipts[name] = read(name, review.sha256?.[name]).body;
  }
  return receipts;
}

function checkEngine(root, engine, tracked) {
  const required = ['encoding', 'frozen', 'models', 'licenses', 'typecheck', 'lint', 'desktop', 'cli', 'test'];
  check(engine.clean === true && engine.fingerprint === fingerprint(root) &&
    engine.indexSha256 === sha256(git(root, 'ls-files', '--stage', '-z')), '工程回执与候选字节或索引不一致');
  check(Array.isArray(engine.steps) && engine.steps.length === required.length &&
    required.every((name, i) => engine.steps[i]?.name === name && engine.steps[i].exitCode === 0),
  '工程检查缺项或失败');
  const files = tracked.filter(name => /^(tests\/.*\.test\.tsx?|scripts\/probes\/.*\.test\.ts)$/.test(name)).length;
  const tests = engine.tests;
  check(files > 0 && tests?.files === files && Number.isSafeInteger(tests.total) && tests.total >= files &&
    tests.passed === tests.total && tests.skipped === 0, '工程测试覆盖不完整');
}

function checkAcceptance(root, { acceptance, engine, review }) {
  check(acceptance.clean === true && acceptance.fingerprint === engine.fingerprint &&
    acceptance.candidate === false && acceptance.scope === 'local-desktop' &&
    acceptance.engineBound === true && acceptance.engineRun === engine.run && acceptance.indexSha256 === engine.indexSha256 &&
    acceptance.engineSha256 === review.sha256.engine &&
    ['main', 'preload', 'renderer'].every(key => typeof engine.desktop?.[key] === 'string' &&
      /^[a-f0-9]{64}$/.test(engine.desktop[key]) && engine.desktop[key] === acceptance.desktop?.[key]),
  '实机验收未绑定本轮工程与桌面产物');
  check(Array.isArray(acceptance.excluded) && acceptance.excluded.length === excluded.length &&
    excluded.every(({ name, reason }, i) => acceptance.excluded[i]?.name === name && acceptance.excluded[i]?.reason === reason),
  '实机未覆盖专项登记不完整');
  const { runs, residuals, skipped, failed } = acceptance;
  check(skipped === 0 && failed === 0 && Array.isArray(residuals) && !residuals.length &&
    Array.isArray(runs) && runs.length === 2 && ['light', 'dark'].every(theme => {
      const run = runs.find(item => item?.theme === theme);
      return run?.name === 'message-actions' && run.passed === true && run.partial === false &&
        run.exitCode === 0 && run.timedOut === false && run.skipped === 0 && run.failed === 0 &&
        !run.error && !run.interrupted && Array.isArray(run.residuals) && !run.residuals.length &&
        run.checks === checks.length && checks.length > 0 && run.turns === 2 && run.consoleErrors === 0 &&
        run.database?.integrity === 'ok' && run.database.foreignKeys === 0;
    }), '实机验收不完整或有残留');
  for (const run of runs) {
    const parts = ['candidates', acceptance.run, run.name, run.theme];
    const bytes = readEvidence(root, parts, 'result');
    check(sha256(bytes) === run.resultSha256, '实机原始结果 SHA256 不一致');
    const raw = JSON.parse(bytes.toString('utf8'));
    check(raw.packet === ['quality', ...parts].join('/') && raw.theme === run.theme &&
      raw.passed === true && raw.partial === false && raw.failed === 0 && raw.skipped === 0 &&
      raw.consoleErrors === 0 && raw.turns === 2 && nonempty(raw.sessionId) &&
      Array.isArray(raw.results) && raw.results.length === run.checks &&
      raw.results.every((item, i) => item?.name === checks[i] && item.ok === true && !item.skipped && !item.partial),
    '实机原始结果未通过或归属错误');
  }
}

// 每组证据只运行一个目标用例。文件名由数组下标确定，不接受回执指定的外部路径。
function checkMutation(root, head, tracked, changed, item, index) {
  const { source, test, assertion, failure } = item;
  check(item.kind === 'production' && item.redExitCode === 1 && item.greenExitCode === 0 &&
    nonempty(assertion) && nonempty(failure) && /^AssertionError[:\s]/.test(failure), '类别、退出码或断言无效');
  check(changed.has(source) && tracked.has(source) &&
    /^(?:src|scripts\/(?:quality|build))\/.+\.(?:tsx?|m?js|cjs)$/.test(source) &&
    !/(?:^|\/)(?:__tests__|tests?|fixtures?)\/|\.(?:test|spec|d)\./i.test(source) &&
    tracked.has(test) && /^(?:tests|scripts\/probes)\/.+\.test\.tsx?$/.test(test), '生产文件或测试不在有效范围');
  function original(name) {
    const bytes = execFileSync('git', ['--no-replace-objects', 'show', head + ':' + name],
      { cwd: root, windowsHide: true, maxBuffer: 32 * 1024 * 1024 });
    check(bytes.length && bytes.equals(fs.readFileSync(path.join(root, name))), '工作树与提交不一致');
    return bytes;
  }
  const before = original(source);
  const testBytes = original(test);
  check(Number.isSafeInteger(item.line) && item.line > 0 &&
    nonempty(testBytes.toString('utf8').split('\n')[item.line - 1]), '断言行无效');
  check(sha256(before) === item.beforeSha256 && item.restoredSha256 === item.beforeSha256 &&
    sha256(testBytes) === item.testSha256 && item.redTestSha256 === item.testSha256 &&
    item.greenTestSha256 === item.testSha256, '源码未恢复或测试文件变化');
  function proof(name) {
    const bytes = readEvidence(root, [head, 'mutations', String(index)], name);
    check(sha256(bytes) === item[name + 'Sha256'], name + ' SHA256 不一致');
    return JSON.parse(bytes.toString('utf8'));
  }
  const edit = proof('diff');
  const { offset, removed, added } = edit;
  check(edit.source === source && Number.isSafeInteger(offset) && offset >= 0 && offset <= before.length &&
    typeof removed === 'string' && typeof added === 'string' && removed.trim() !== added.trim(), '差异格式或目标无效');
  const end = offset + Buffer.byteLength(removed);
  check(before.subarray(offset, end).equals(Buffer.from(removed)), '差异与原文不符');
  const after = Buffer.concat([before.subarray(0, offset), Buffer.from(added), before.subarray(end)]);
  check(after.length && sha256(after) === item.mutatedSha256 && !after.equals(before), '无法重建生产变异');
  for (const passed of [false, true]) {
    const log = proof(passed ? 'green' : 'red');
    const file = log.testResults?.[0];
    // -t 会把同文件未选中的用例记为 skipped，目标本身必须且只能实际运行一次。
    const rows = file?.assertionResults;
    check(Array.isArray(rows) && rows.length > 0 && rows.every(row => row.fullName === assertion ||
      row.status === 'skipped'), '日志含非目标运行');
    const targets = rows.filter(row => row.fullName === assertion);
    const result = targets[0];
    const status = passed ? 'passed' : 'failed';
    check(log.success === passed && log.numTotalTests === rows.length && log.numPendingTests === rows.length - 1 &&
      log.numPassedTests === Number(passed) &&
      log.numFailedTests === Number(!passed) && Array.isArray(log.testResults) && log.testResults.length === 1 &&
      file.status === status && file.name.replaceAll('\\', '/').endsWith('/' + test) &&
      targets.length === 1 &&
      result.fullName === assertion && result.status === status && Array.isArray(result.failureMessages) &&
      (passed ? result.failureMessages.length === 0 : result.failureMessages.length === 1 &&
        result.failureMessages[0].split(/\r?\n/, 1)[0] === failure &&
        result.failureMessages[0].split(/\r?\n/).some(line =>
          line.trimStart().startsWith('at ') && line.replaceAll('\\', '/').includes(
            file.name.replaceAll('\\', '/') + ':' + item.line + ':'))), '目标用例、失败断言或恢复日志不符');
  }
}

function checkReviews(root, head, { review, independent, mutation, visual }, tracked) {
  const { base } = review;
  check(oid(base) && base !== head && independent.base === base, '审查范围不一致');
  git(root, 'merge-base', '--is-ancestor', base, head);
  const changed = git(root, 'diff', '--no-renames', '--name-only', '-z', base, head, '--').split('\0').filter(Boolean);
  check(changed.length > 0, '审查差异为空');
  check(review.decision === 'ACCEPT', '主会话尚未回审接受');
  const fields = ['reviewer', 'model', 'framework', 'materials'];
  const normalized = value => value.normalize('NFKC').trim().toLowerCase();
  check([review, independent].every(record => fields.every(key => nonempty(record[key]))) &&
    independent.independentContext === true &&
    normalized(review.reviewer) !== normalized(independent.reviewer) &&
    fields.slice(1).some(key => normalized(review[key]) !== normalized(independent[key])),
  '审查独立性不足');
  check(independent.standards === 'PASS' && independent.spec === 'PASS' &&
    nonempty(independent.standardsBasis) && nonempty(independent.specBasis) &&
    independent.p0 === 0 && independent.p1 === 0, '独立审查双轴或 P0/P1 未通过');
  check(Array.isArray(mutation.cases) && mutation.cases.length > 0, '变异验证缺少证据');
  const changedFiles = new Set(changed);
  const seenMutations = new Set();
  mutation.cases.forEach((item, index) => {
    try {
      // 同一生产变更可以检验不同断言，复制原始日志或更换目录不能重复计数。
      const key = JSON.stringify([item.source, item.mutatedSha256, item.test, item.assertion, item.line]);
      check(!seenMutations.has(key), '同一生产变异和断言重复登记');
      seenMutations.add(key);
      checkMutation(root, head, tracked, changedFiles, item, index);
    } catch (error) {
      throw new Error('变异验证第 ' + (index + 1) + ' 项失败，' + error.message, { cause: error });
    }
  });
  const touchesUI = changed.some(file => /^(?:src\/(?:renderer|preload)\/|resources\/)|\.(?:tsx|css|html)$/i.test(file));
  check(visual.applicable === true
    ? visual.light === 'PASS' && visual.dark === 'PASS' && visual.p0 === 0 && visual.p1 === 0
    : visual.applicable === false && !touchesUI && nonempty(visual.reason) &&
      visual.light === undefined && visual.dark === undefined && !('p0' in visual) && !('p1' in visual),
  '视觉检查未通过或不适用理由不足');
}

// 主回审绑定其余五份文件的实际字节，交接时再绑定主回审本身。此处不生成任何审查结论。
export function checkRelease(root, locked = {}) {
  try {
    check(!process.env.GIT_DIR && !process.env.GIT_WORK_TREE && !process.env.GIT_INDEX_FILE &&
      fs.realpathSync(git(root, 'rev-parse', '--show-toplevel').trim()) === fs.realpathSync(root),
    '仓库根目录或索引被重定向');
    const [head, tree] = git(root, 'rev-parse', 'HEAD', 'HEAD^{tree}').trim().split(/\r?\n/);
    check(oid(head) && oid(tree) && (locked.head === undefined || locked.head === head) &&
      (locked.tree === undefined || locked.tree === tree), '提交或树已变化');
    const entries = git(root, 'ls-files', '-v', '-z').split('\0').filter(Boolean);
    check(entries.length > 0 && entries.every(row => row.startsWith('H ')) &&
      !git(root, 'status', '--porcelain', '-z', '--untracked-files=all', '--ignore-submodules=none'),
    '候选工作树、暂存区或跟踪标记异常');
    const receipts = readReceipts(root, head, tree);
    check(locked.digest === undefined || locked.digest === receipts.digest, '主回审已变化');
    checkEngine(root, receipts.engine, entries.map(row => row.slice(2)));
    checkAcceptance(root, receipts);
    checkReviews(root, head, receipts, new Set(entries.map(row => row.slice(2))));
    return { head, tree, digest: receipts.digest, desktop: receipts.engine.desktop };
  } catch (error) {
    throw new Error('[release-gate] 拒绝发布，' + error.message, { cause: error });
  }
}

/**
 * 第二阶段（桌面二进制制品）准入门禁：
 * 强制先经第一阶段源码候选核验（checkRelease）取得真实主回审摘要，再核验实际解包目录、
 * 完整分发文件清单、可信原生二进制基线、路线 A 政策清单（禁止裸开关）及 Setup/Portable 载荷强绑定。
 */
export function checkArtifactRelease(root, options = {}) {
  try {
    // Stage 2 实现仅在真正调用制品门禁时惰性加载，保持 Stage 1 checkRelease 独立可拷贝运行，无加载期循环/缺失依赖
    const requireStage2 = createRequire(import.meta.url);
    const { verifyArtifactLicenseReceipt } = requireStage2('../build/verify-release-artifact.mjs');
    const defaultPolicyPath = path.resolve(path.dirname(script), '../build/runtime-license-policy.json');
    const verifyStage1Fn = options.verifyStage1Fn ?? checkRelease;
    const stage1 = verifyStage1Fn(root, options.locked ?? {});
    const receiptPath =
      options.receiptPath ??
      (stage1.head ? path.join(root, 'evidence', 'quality', stage1.head, 'artifact-license.json') : null);
    const verified = verifyArtifactLicenseReceipt({
      rootDir: root,
      receiptPath,
      locked: stage1,
      unpackedDir: options.unpackedDir ?? path.join(root, 'release', 'win-unpacked'),
      setupPath: options.setupPath ?? null,
      portablePath: options.portablePath ?? null,
      policyPath: options.policyPath !== undefined ? options.policyPath : defaultPolicyPath,
      manifestPath: options.manifestPath,
      trustedBinariesPath: options.trustedBinariesPath,
      expectedPlatform: options.expectedPlatform,
      expectedArch: options.expectedArch,
      allowRuntimeLgpl: Boolean(options.allowRuntimeLgpl),
      requireSetup: options.requireSetup !== false,
      requirePortable: options.requirePortable !== false,
      allowUnpackedOnly: Boolean(options.allowUnpackedOnly),
      autoVerifyRecordedPackages: options.autoVerifyRecordedPackages !== false,
      extractPayloadFn: options.extractPayloadFn,
      verifyStage1Fn: () => stage1,
    });
    return { ...stage1, artifactReceiptSha256: verified.receiptSha256, artifactReceipt: verified.receipt };
  } catch (error) {
    throw new Error('[release-gate:artifact] 拒绝二进制放行，' + (error instanceof Error ? error.message : String(error)), { cause: error });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === script) {
  try {
    check(process.argv.length === 2, '检查命令不接受附加参数');
    const { head, tree } = checkRelease(path.resolve(path.dirname(script), '../..'));
    console.log('[release-gate] 证据校验通过', { head, tree });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
