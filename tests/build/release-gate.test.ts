import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const roots: string[] = [];
const gate = 'scripts/quality/release-gate.mjs';
const dist = 'scripts/build/run-dist.mjs';
const install = 'scripts/m655-install.mjs';
const setup = 'release/Jiushililu-Setup-1.0.0-x64.exe';
const sha = (bytes: string) => createHash('sha256').update(bytes).digest('hex');

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

function fixture(ui = false) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'jsll-release-'));
  roots.push(cwd);
  const full = (name: string) => path.join(cwd, name);
  const write = (name: string, content: string) => {
    fs.mkdirSync(path.dirname(full(name)), { recursive: true });
    fs.writeFileSync(full(name), content);
  };
  const git = (...args: string[]) => execFileSync('git', [
    '-c', 'user.name=Gazer-887', '-c', 'user.email=226356882+Gazer-887@users.noreply.github.com',
    '-c', 'core.autocrlf=false', '-c', 'core.hooksPath=.empty-hooks', ...args,
  ], { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
  git('init');
  write('.gitignore', 'evidence/\nrelease/\nnode_modules/\nout/\n/build/\n');
  write('package.json', '{"type":"module","version":"1.0.0"}');
  const test = 'tests/example.test.ts';
  const testText = "it('缺回执必拒', () => {\n  expect(allowed()).toBe(false);\n});";
  write(test, testText);
  for (const file of [dist, install, gate, 'scripts/quality/engine.mjs', 'scripts/acceptance/suite-runtime.mjs']) {
    write(file, fs.readFileSync(file, 'utf8'));
  }
  write('scripts/build/build-sandbox-helper.mjs', `
    import fs from 'node:fs';
    export function ensureSandboxHelperBuilt() { fs.writeFileSync('out/started', 'yes'); }
  `);
  write('scripts/build/run-electron-vite.mjs', `
    import fs from 'node:fs';
    if (process.env.DRIFT) fs.appendFileSync('package.json', ' ');
    if (process.env.DRIFT_DESKTOP) fs.appendFileSync('out/main/index.js', ' ');
  `);
  write('scripts/build/run-cli-build.mjs', "throw Error('桌面构建已包含 CLI，禁止重复调用')");
  // Stage 2 真实制品与 Setup 载荷许可审计由 tests/security/release-artifact-gate.test.ts 独立覆盖；
  // 此处隔离测试 Stage 1 准入、参数拦截、新鲜度核验与下游接线，提供轻量 Stage 2 夹具桩。
  write('scripts/build/audit-artifact-licenses.mjs', "export const DEFAULT_RUNTIME_POLICY_PATH = 'scripts/build/runtime-license-policy.json';\n");
  write('scripts/build/verify-release-artifact.mjs', `
    import fs from 'node:fs';
    import path from 'node:path';
    import crypto from 'node:crypto';
    export function verifyUnpackedArtifact() {
      return {
        platform: 'win32',
        arch: 'x64',
        fileCount: 3,
        fileManifestSha256: '${'d'.repeat(64)}',
        fileManifest: [],
        policyLoaded: { policy: { policyId: 'mile90-electron-runtime-route-a-v1' }, sha256: '${'b'.repeat(64)}' },
        trustedBinariesLoaded: { sha256: '${'c'.repeat(64)}' },
        electronVersion: '44.9.3',
        chromiumVersion: '152.0.7977.167',
        appAsarSha256: '${'a'.repeat(64)}',
        ffmpegDllSha256: '${'f'.repeat(64)}',
        mainExeSha256: '${'e'.repeat(64)}',
        licenseFileHashes: {},
        audit: { counts: {}, chromiumLgplSummary: { categoryCounts: {} }, publicBinaryDistributionPrerequisites: [] },
      };
    }
    export function verifySetupAgainstUnpacked({ setupPath }) {
      const buf = fs.readFileSync(setupPath);
      return { targetKind: 'setup', setupFile: path.basename(setupPath), setupSize: buf.length, setupSha256: crypto.createHash('sha256').update(buf).digest('hex'), app64Sha256: '${'6'.repeat(64)}', fileCount: 3, fileManifestSha256: '${'d'.repeat(64)}' };
    }
    export function verifyPortableAgainstUnpacked({ portablePath }) {
      const buf = fs.readFileSync(portablePath);
      return { targetKind: 'portable', portableFile: path.basename(portablePath), portableSize: buf.length, portableSha256: crypto.createHash('sha256').update(buf).digest('hex'), app64Sha256: '${'7'.repeat(64)}', fileCount: 3, fileManifestSha256: '${'d'.repeat(64)}' };
    }
    export function buildArtifactLicenseReceipt({ head, tree, reviewSha256, setupResult, portableResult }) {
      return {
        version: 1, stage: 'desktop-binary-artifact', officialReleaseEligible: true,
        head, tree, reviewSha256, platform: 'win32', arch: 'x64', passed: true, partial: false,
        fileCount: 3, fileManifestSha256: '${'d'.repeat(64)}',
        buildTargets: {
          unpacked: { targetKind: 'unpacked', platform: 'win32', arch: 'x64', fileCount: 3, fileManifestSha256: '${'d'.repeat(64)}' },
          setup: setupResult ? { targetKind: 'setup', file: setupResult.setupFile, size: setupResult.setupSize, sha256: setupResult.setupSha256, app64Sha256: setupResult.app64Sha256, fileCount: 3, fileManifestSha256: '${'d'.repeat(64)}' } : null,
          portable: portableResult ? { targetKind: 'portable', file: portableResult.portableFile, size: portableResult.portableSize, sha256: portableResult.portableSha256, app64Sha256: portableResult.app64Sha256, fileCount: 3, fileManifestSha256: '${'d'.repeat(64)}' } : null,
        },
      };
    }
    export function writeArtifactLicenseReceipt(targetPath, receipt) {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.writeFileSync(targetPath, JSON.stringify(receipt, null, 2));
      return { path: targetPath, sha256: '${'1'.repeat(64)}' };
    }
  `);
  for (const name of ['out/cli/bin.js', 'build/cli/m90.exe', 'build/cli/mile90.exe']) {
    write(name, 'fixture');
  }
  write(setup, 'old');
  write('out/main/index.js', 'main');
  write('out/preload/index.cjs', 'preload');
  write('out/renderer/index.html', 'renderer');
  write('node_modules/electron-builder/cli.js', `
    const fs = require('node:fs');
    fs.writeFileSync('out/builder', process.argv.slice(2).join(' '));
    if (!process.argv.includes('--dir') && !process.env.STALE) fs.writeFileSync('${setup}', 'new');
    if (!process.argv.includes('--dir') && !process.env.STALE_PORTABLE) {
      fs.writeFileSync('release/Jiushililu-Portable-1.0.0-x64.exe', 'portable');
      fs.writeFileSync('${setup}.blockmap', 'map');
    }
    if (process.env.CHANGE) fs.appendFileSync(process.env.CHANGE, ' ');
  `);
  // 只允许探测临时仓的模拟进程列表，阻止任何真实安装或系统探测。
  write('out/guard.cjs', `
    const cp = require('node:child_process');
    const fs = require('node:fs');
    const exec = cp.execFileSync;
    cp.execFileSync = (cmd, ...args) => {
      if (cmd === 'git') return exec(cmd, ...args);
      if (cmd !== 'tasklist.exe') throw Error('unexpected process');
      fs.writeFileSync('out/probe', cmd);
      return '"electron.exe"';
    };
    require('node:module').syncBuiltinESMExports();
  `);
  git('add', '.gitignore', 'package.json', 'tests', 'scripts');
  git('commit', '-m', 'base');
  const base = git('rev-parse', 'HEAD');
  const source = ui ? 'src/renderer/index.tsx' : 'src/core/index.ts';
  write(source, 'candidate');
  git('add', source);
  git('commit', '-m', 'candidate');
  const head = git('rev-parse', 'HEAD');
  const dir = 'evidence/quality/' + head;
  const common = { version: 1, head, tree: git('rev-parse', 'HEAD^{tree}'), passed: true, partial: false };
  const { desktop, fingerprint, indexSha256, checks, excluded } = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '--eval', `
    import { revision, desktopHashes } from './scripts/quality/engine.mjs';
    import * as suite from './scripts/acceptance/suite-runtime.mjs';
    console.log(JSON.stringify({ ...revision('.'), desktop: desktopHashes('.'), checks: suite.checks, excluded: suite.excluded }));
  `], { cwd, encoding: 'utf8' }));
  const engine = {
    ...common, run: randomUUID(), clean: true, desktop, fingerprint, indexSha256,
    steps: 'encoding frozen models licenses typecheck lint desktop cli test'.split(' ').map(name => ({ name, exitCode: 0 })),
    tests: { files: 1, total: 3, passed: 3, skipped: 0 },
  };
  const runId = randomUUID();
  function writeResult(theme: string, names: string[] = checks) {
    const packet = 'quality/candidates/' + runId + '/message-actions/' + theme;
    const bytes = JSON.stringify({
      packet, theme, passed: true, partial: false, failed: 0, skipped: 0,
      turns: 2, consoleErrors: 0, sessionId: 'test',
      results: names.map(name => ({ name, ok: true })),
    });
    write('evidence/' + packet + '/result.json', bytes);
    return sha(bytes);
  }
  const acceptance = {
    ...common, run: runId, clean: true, fingerprint, indexSha256, candidate: false, engineSha256: sha(JSON.stringify(engine)), desktop,
    engineBound: true, engineRun: engine.run, excluded,
    scope: 'local-desktop', skipped: 0, failed: 0, residuals: [] as string[],
    runs: ['light', 'dark'].map(theme => ({
      name: 'message-actions', theme, exitCode: 0, passed: true, partial: false, skipped: 0, failed: 0,
      interrupted: false, residuals: [] as string[], resultSha256: writeResult(theme),
      timedOut: false, checks: 9, database: { integrity: 'ok', foreignKeys: 0 }, turns: 2, consoleErrors: 0,
    })),
  };
  const independent = {
    ...common, base, reviewer: 'reviewer', model: 'A', framework: 'standards', materials: 'diff',
    independentContext: true, standards: 'PASS', spec: 'PASS', p0: 0, p1: 0,
    standardsBasis: 'AGENTS.md §5', specBasis: 'plan19 发布准入',
  };
  const assertion = '缺回执必拒';
  const proof = (name: string, data: unknown) => {
    const bytes = JSON.stringify(data);
    write(dir + '/mutations/0/' + name + '.json', bytes);
    return sha(bytes);
  };
  const diff = { source, offset: 0, removed: 'candidate', added: 'mutant' };
  const failure = 'AssertionError: expected true to be false';
  const resultLog = (passed: boolean) => ({
    success: passed, numFailedTests: passed ? 0 : 1, numPassedTests: passed ? 1 : 0, numTotalTests: 1, numPendingTests: 0,
    testResults: [{ name: full(test), status: passed ? 'passed' : 'failed', assertionResults: [{
      fullName: assertion, status: passed ? 'passed' : 'failed', failureMessages: passed ? [] : [failure + '\n    at ' + full(test) + ':2:3'],
    }] }],
  });
  const mutation = { ...common, cases: [{
    kind: 'production', source, test, assertion, failure, line: 2, redExitCode: 1, greenExitCode: 0,
    beforeSha256: sha('candidate'), mutatedSha256: sha('mutant'), restoredSha256: sha('candidate'),
    testSha256: sha(testText), redTestSha256: sha(testText), greenTestSha256: sha(testText),
    diffSha256: proof('diff', diff), redSha256: proof('red', resultLog(false)), greenSha256: proof('green', resultLog(true)),
  }] };
  const visual: typeof common & { applicable: boolean; light?: string; dark?: string; p0?: number; p1?: number; reason?: string } =
    { ...common, applicable: true, light: 'PASS', dark: 'PASS', p0: 0, p1: 0 };
  const review = {
    ...common, base, reviewer: 'owner', model: 'B', framework: 'implementation', materials: 'diff',
    decision: 'ACCEPT', sha256: {} as Record<string, string>,
  };
  const docs = { engine, acceptance, independent, mutation, visual, review };
  function receipts(change?: (data: typeof docs) => void) {
    const data = structuredClone(docs);
    change?.(data);
    for (const [name, doc] of Object.entries(data)) {
      const bytes = JSON.stringify(doc);
      write(dir + '/' + name + '.json', bytes);
      if ('run' in doc) write('evidence/quality/candidates/' + doc.run + '/' + name + '.json', bytes);
      if (name !== 'review') data.review.sha256[name] = sha(bytes);
    }
  }
  function run(script: string, args: string[] = [], env: Record<string, string> = {}) {
    const result = spawnSync(process.execPath, ['--require', full('out/guard.cjs'), script, ...args], {
      cwd, encoding: 'utf8', timeout: 30000,
      env: { ...process.env, M90_INSTALL_DIR: full('out/app'), M90_DATA_DIR: full('out/data'), ...env },
    });
    if (result.error) throw result.error;
    return result;
  }
  function untouched() {
    for (const name of ['out/started', 'out/builder', 'out/probe', 'out/app', 'release/archive', 'evidence/e2e-real-2026-11-18']) {
      expect(fs.existsSync(full(name)), name).toBe(false);
    }
    expect(fs.readFileSync(full(setup), 'utf8')).toBe('old');
    expect(git('tag')).toBe('');
  }
  return { full, write, git, dir, source, receipts, run, untouched, checks, writeResult, proof, resultLog, diff };
}

describe('发布准入真入口', () => {
  it('不同目录不能重复登记同一处变异和目标断言', () => {
    const repo = fixture();
    repo.receipts();
    expect(repo.run(gate).status).toBe(0);
    const base = repo.full(repo.dir + '/mutations');
    fs.cpSync(path.join(base, '0'), path.join(base, '1'), { recursive: true });
    repo.receipts(data => data.mutation.cases.push({ ...data.mutation.cases[0]! }));
    const result = repo.run(gate);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('重复登记');
    repo.untouched();
  });

  it('生产变异需要可重建差异、原测试、目标断言失败与同一用例恢复', () => {
    const repo = fixture();
    repo.receipts();
    expect(repo.run(gate).status).toBe(0);
    const reject = (patch: Record<string, unknown>) => {
      repo.receipts(data => Object.assign(data.mutation.cases[0]!, patch));
      const result = repo.run(gate);
      expect(result.status, JSON.stringify(patch)).toBe(1);
      expect(result.stderr).toContain('变异');
    };
    reject({ kind: 'assertion-self-check' });
    reject({ source: 'tests/example.test.ts' });
    reject({ redTestSha256: sha('改预期') });
    reject({ restoredSha256: sha('未恢复') });
    reject({ mutatedSha256: sha('candidate') });
    reject({ assertion: '另一个测试' });
    reject({ line: 1 });
    reject({ failure: 'AssertionError: 另一个分支' });
    reject({ redSha256: sha('伪造') });
    reject({ diffSha256: repo.proof('diff', { ...repo.diff, added: 'different' }) });
    repo.proof('diff', repo.diff);
    reject({ greenSha256: repo.proof('green', repo.resultLog(false)) });
    repo.proof('green', repo.resultLog(true));
    fs.unlinkSync(repo.full(repo.dir + '/mutations/0/red.json'));
    reject({});
    repo.untouched();
  }, 90000);
  it('缺失证据时，打包、签发夹具及覆装均在首个副作用前拒绝', () => {
    const repo = fixture();
    for (const r of [repo.run(dist), repo.run(dist, ['--update-manifest-fixture']), repo.run(install)]) {
      expect(r.status).toBe(1);
      expect(r.stderr).toContain('[release-gate]');
    }
    repo.untouched();
  });

  it('只允许纯目录构建和只读覆装演练，禁止混入发布参数', () => {
    const repo = fixture();
    for (const args of [['--dir', '--publish', 'always'], ['--dir', '--update-manifest-fixture'], ['--dir=false'], ['--dir', '--dir']]) {
      expect(repo.run(dist, args).status).toBe(2);
    }
    expect(repo.run(install, ['--dry-run', '--force']).status).toBe(2);
    expect(repo.run(install, ['--dry-run', '--skip-tag']).stdout).toContain('DRY_RUN');
    repo.untouched();
    expect(repo.run(dist, ['--dir']).status).toBe(0);
    expect(fs.readFileSync(repo.full('out/builder'), 'utf8')).toBe('--win --config electron-builder.yml --publish never --dir');
    expect(fs.readFileSync(repo.full(setup), 'utf8')).toBe('old');
  });

  it('放行完整证据，只读检查无副作用，两个正式入口均实际抵达隔离下游', () => {
    const repo = fixture();
    repo.receipts();
    const check = repo.run(gate);
    expect(check.status, check.stderr).toBe(0);
    repo.untouched();
    const result = repo.run(dist);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('DIST_SETUP_SHA256=' + sha('new'));
    const inventory = JSON.parse(result.stdout.split('DIST_ARTIFACTS=')[1]!.split('\n')[0]!);
    expect(inventory).toEqual({
      [path.basename(setup)]: sha('new'),
      [path.basename(setup) + '.blockmap']: sha('map'),
      'Jiushililu-Portable-1.0.0-x64.exe': sha('portable'),
    });
    expect(fs.readFileSync(repo.full('out/builder'), 'utf8')).toBe('--win --config electron-builder.yml --publish never');
    const stopped = repo.run(install);
    expect(stopped.status).toBe(1);
    expect(stopped.stdout).toContain('✗ 没有运行中的九十里路');
    expect(fs.existsSync(repo.full('out/probe'))).toBe(true);
    expect(repo.git('tag')).toBe('');
  });

  it('实机原始清单替换掉连续收发后，即使数量和全部摘要正确也禁止打包与覆装', () => {
    const repo = fixture();
    repo.receipts();
    expect(repo.run(gate).status).toBe(0);
    const names: string[] = [...repo.checks];
    expect(names[1]).toBe('同一会话连续两轮收发');
    names[1] = '窗口已出现';
    repo.receipts(data => { data.acceptance.runs[0].resultSha256 = repo.writeResult('light', names); });
    for (const entry of [gate, dist, install]) {
      const result = repo.run(entry);
      expect(result.status, entry).toBe(1);
      expect(result.stderr).toContain('实机原始结果');
    }
    repo.untouched();
  });

  it('拒绝把局部预跑、漏报未覆盖专项或错轮回执当成已签收实机', () => {
    const repo = fixture();
    repo.receipts();
    expect(repo.run(gate).status).toBe(0);
    repo.receipts(data => { data.acceptance.scope = 'isolated-update'; });
    expect(repo.run(gate).stderr).toContain('未绑定');
    repo.receipts(data => { data.acceptance.excluded = []; });
    expect(repo.run(gate).stderr).toContain('未覆盖');
    repo.receipts(data => { data.acceptance.engineBound = false; });
    expect(repo.run(dist).stderr).toContain('未绑定');
    repo.receipts(data => { data.acceptance.engineRun = randomUUID(); });
    expect(repo.run(install).stderr).toContain('未绑定');
    repo.untouched();
  });

  it('主回审即使重新登记哈希也不能放行失败、残缺或错误候选的回执', () => {
    const repo = fixture(true);
    const reject = (change: Parameters<typeof repo.receipts>[0], message: string) => {
      repo.receipts(change);
      const result = repo.run(gate);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(message);
    };
    reject(data => { data.engine.steps.pop(); }, '工程检查');
    reject(data => { data.engine.steps.splice(6, 0, data.engine.steps.pop()!); }, '工程检查');
    reject(data => { data.engine.steps[0].exitCode = 1; }, '工程检查');
    reject(data => { data.engine.tests.files = 0; }, '工程测试');
    reject(data => { data.engine.tests.skipped = 1; }, '工程测试');
    reject(data => { data.engine.fingerprint = sha('different'); }, '候选字节');
    reject(data => { data.acceptance.partial = true; }, 'acceptance 回执');
    reject(data => { data.acceptance.engineSha256 = sha('different'); }, '未绑定');
    reject(data => { data.acceptance.runs[0].database.foreignKeys = 1; }, '实机验收不完整');
    reject(data => { data.acceptance.runs[1].theme = 'light'; }, '实机验收不完整');
    reject(data => { data.acceptance.residuals.push('alive'); }, '实机验收不完整');
    reject(data => { data.acceptance.runs[0].residuals.push('alive'); }, '实机验收不完整');
    reject(data => { data.acceptance.runs[0].interrupted = true; }, '实机验收不完整');
    reject(data => { data.acceptance.runs[0].resultSha256 = sha('changed'); }, '原始结果 SHA256');
    reject(data => { data.independent.passed = false; }, 'independent 回执');
    reject(data => { data.independent.head = data.review.base; }, 'independent 回执');
    reject(data => { data.independent.reviewer = ' OWNER '; }, '独立性');
    reject(data => { data.independent.standards = 'FAIL'; }, '双轴');
    reject(data => { data.independent.spec = 'FAIL'; }, '双轴');
    reject(data => { data.independent.p1 = 1; }, '双轴');
    reject(data => { data.review.decision = 'PENDING'; }, '回审接受');
    reject(data => { data.mutation.cases = []; }, '变异验证');
    reject(data => { data.visual.dark = 'FAIL'; }, '视觉检查');
    reject(data => {
      data.visual = { ...data.review, applicable: false, reason: '跳过' };
    }, '视觉检查');
    repo.untouched();
  }, 90000);

  it('拒绝篡改、缺项、联接目录及跨提交重放', () => {
    const repo = fixture();
    repo.receipts();
    const location = repo.full(repo.dir);
    fs.appendFileSync(path.join(location, 'independent.json'), ' ');
    expect(repo.run(dist).stderr).toContain('SHA256');
    repo.receipts();
    fs.unlinkSync(path.join(location, 'mutation.json'));
    expect(repo.run(install).stderr).toContain('mutation 回执缺失');
    repo.receipts();
    const alternate = repo.full('evidence/alternate');
    fs.renameSync(location, alternate);
    fs.symlinkSync(alternate, location, 'junction');
    try {
      expect(repo.run(gate).stderr).toContain('重定向');
    } finally {
      fs.unlinkSync(location);
    }
    repo.write(repo.source, 'another revision');
    repo.git('add', repo.source);
    repo.git('commit', '-m', 'new');
    fs.renameSync(alternate, repo.full('evidence/quality/' + repo.git('rev-parse', 'HEAD')));
    expect(repo.run(dist).stderr).toContain('review 回执');
    repo.untouched();
  });

  it('工作树、暂存区、隐藏的改动均不放行', () => {
    const repo = fixture();
    repo.receipts();
    repo.write('src/new.ts', 'extra');
    expect(repo.run(gate).stderr).toContain('工作树');
    fs.unlinkSync(repo.full('src/new.ts'));
    repo.write(repo.source, 'modified');
    expect(repo.run(dist).stderr).toContain('工作树');
    repo.git('update-index', '--assume-unchanged', repo.source);
    expect(repo.run(gate).stderr).toContain('跟踪标记');
    repo.git('update-index', '--no-assume-unchanged', repo.source);
    repo.git('add', repo.source);
    repo.write(repo.source, 'candidate');
    expect(repo.run(gate).stderr).toContain('暂存区');
    repo.untouched();
  });

  it('在交接前后重验候选、证据、桌面产物及本轮安装包', () => {
    const repo = fixture();
    repo.receipts();
    expect(repo.run(dist, [], { DRIFT: '1' }).stderr).toContain('工作树');
    repo.write('package.json', '{"type":"module","version":"1.0.0"}');
    expect(repo.run(dist, [], { DRIFT_DESKTOP: '1' }).stderr).toContain('构建产物已变化');
    expect(fs.existsSync(repo.full('out/builder'))).toBe(false);
    repo.write('out/main/index.js', 'main');
    expect(repo.run(dist, [], { STALE: '1' }).stderr).toContain('from this build');
    const stalePortable = repo.run(dist, [], { STALE_PORTABLE: '1' });
    expect(stalePortable.status).toBe(1);
    expect(stalePortable.stderr).toContain('from this build');
    expect(stalePortable.stdout).not.toContain('DIST_SETUP_SHA256');
    const changed = repo.run(dist, [], { CHANGE: repo.dir + '/review.json' });
    expect(changed.stderr).toContain('主回审已变化');
    expect(changed.stdout).not.toContain('DIST_SETUP_SHA256');
    expect(repo.git('tag')).toBe('');
  });
});

it('发布不再依赖旧桌面桥 打包资源', () => {
  expect(fs.readFileSync('electron-builder.yml', 'utf8')).not.toContain('uia-bridge');
});

describe('R03 变异去重与合法不同变异边界回归', () => {
  it('不同生产变异摘要命中同一断言可放行，仅格式化或换目录重复登记仍拒绝', () => {
    const repo = fixture();
    repo.receipts();
    expect(repo.run(gate).status).toBe(0);

    // 合法不同变异：同 source/test/assertion/line，但生产变异后内容与 mutatedSha256 不同。
    const dir = repo.dir + '/mutations/1';
    const diff2Obj = { source: repo.source, offset: 0, removed: 'candidate', added: 'mutant-alt' };
    const diff2Str = JSON.stringify(diff2Obj);
    repo.write(dir + '/diff.json', diff2Str);
    const redObj = repo.resultLog(false);
    const greenObj = repo.resultLog(true);
    repo.write(dir + '/red.json', JSON.stringify(redObj));
    repo.write(dir + '/green.json', JSON.stringify(greenObj));
    const altItem = {
      ...repoProof0(repo),
      mutatedSha256: sha('mutant-alt'),
      diffSha256: sha(diff2Str),
      redSha256: sha(JSON.stringify(redObj)),
      greenSha256: sha(JSON.stringify(greenObj)),
    };
    repo.receipts(data => data.mutation.cases.push(altItem));
    const legit = repo.run(gate);
    expect(legit.status, legit.stderr).toBe(0);
    repo.untouched();

    // 复制同一变异但仅换 red.json 的 JSON 缩进（内容等价、文件字节摘要不同），去重仍按语义字段拒绝。
    const dir2 = repo.dir + '/mutations/1';
    const prettyRed = JSON.stringify(redObj, null, 2);
    repo.write(dir2 + '/diff.json', JSON.stringify(repo.diff));
    repo.write(dir2 + '/red.json', prettyRed);
    const dupItem = {
      ...repoProof0(repo),
      redSha256: sha(prettyRed),
      diffSha256: sha(JSON.stringify(repo.diff)),
    };
    repo.receipts(data => data.mutation.cases.push(dupItem));
    for (const [name, expected] of Object.entries({
      diff: dupItem.diffSha256, red: dupItem.redSha256, green: dupItem.greenSha256,
    })) {
      expect(sha(fs.readFileSync(repo.full(dir2 + '/' + name + '.json'), 'utf8')), name).toBe(expected);
    }
    const dup = repo.run(gate);
    expect(dup.status).toBe(1);
    expect(dup.stderr).toContain('重复登记');
    repo.untouched();
  });
});

type GateMutationCaseR03 = {
  kind: string; source: string; test: string; assertion: string; failure: string; line: number;
  redExitCode: number; greenExitCode: number; beforeSha256: string; mutatedSha256: string; restoredSha256: string;
  testSha256: string; redTestSha256: string; greenTestSha256: string; diffSha256: string; redSha256: string; greenSha256: string;
};

function repoProof0(repo: ReturnType<typeof fixture>): GateMutationCaseR03 {
  const raw = fs.readFileSync(repo.full(repo.dir + '/mutation.json'), 'utf8');
  return JSON.parse(raw).cases[0] as GateMutationCaseR03;
}
