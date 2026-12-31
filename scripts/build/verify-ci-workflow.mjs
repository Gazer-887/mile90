#!/usr/bin/env node
/**
 * 公开仓 GitHub Actions 工作流（.github/workflows/ci.yml）结构化解析与白名单校验器（R4 §四.1）。
 *
 * 严格禁止直接执行未经审查的 YAML 命令文本：
 * 1. 使用 js-yaml（JSON_SCHEMA，禁用自定义标签）结构化解析所有 jobs.*.steps[].run，
 *    杜绝正则遗漏 `- name: ...\n  run: ...` 或多行折叠块；
 * 2. 拒绝自定义 shell / working-directory 字段，防解释器差异绕过；
 * 3. 逐条对照受审白名单映射为固定安全 argv；任何新增、删改或未审查命令立即抛错拒绝。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const requireYaml = createRequire(import.meta.url);
const yaml = requireYaml('js-yaml');

const SAFE_TEST_FILE_RE = /^tests\/[A-Za-z0-9._/-]+\.test\.tsx?$/;

export function parseWorkflowRunSteps(yamlText) {
  const doc = yaml.load(yamlText, { schema: yaml.JSON_SCHEMA });
  assert.ok(doc && typeof doc === 'object' && !Array.isArray(doc), 'ci.yml 顶层必须是 YAML mapping');
  assert.ok(doc.jobs && typeof doc.jobs === 'object' && !Array.isArray(doc.jobs), 'ci.yml 缺少 jobs');
  const runs = [];
  for (const jobId of Object.keys(doc.jobs)) {
    const job = doc.jobs[jobId];
    assert.ok(job && typeof job === 'object' && Array.isArray(job.steps), `job ${jobId} 缺少 steps 数组`);
    for (const step of job.steps) {
      assert.ok(step && typeof step === 'object' && !Array.isArray(step), `job ${jobId} 存在非 mapping 步骤`);
      if (step.run === undefined) continue;
      assert.equal(typeof step.run, 'string', `job ${jobId} 的 run 字段必须是字符串`);
      if (step.shell !== undefined) {
        throw new Error(`拒绝带自定义 shell 字段的 CI run 步骤（防解释器绕过）：${String(step.shell)}`);
      }
      if (step['working-directory'] !== undefined) {
        throw new Error(`拒绝带自定义 working-directory 的 CI run 步骤：${String(step['working-directory'])}`);
      }
      runs.push(step.run.trim());
    }
  }
  return runs;
}

export function mapReviewedStep(rawRun, { npmBin, npxBin, vitestJsonOut, cloneDir }) {
  const exactAllowlist = {
    'npm ci': {
      name: 'npm ci (official registry)',
      cmd: npmBin,
      args: ['ci', '--registry=https://registry.npmjs.org/'],
    },
    'npx install-electron': {
      name: 'npx install-electron',
      cmd: npxBin,
      args: ['install-electron'],
    },
    'node scripts/check-bom.mjs --all': {
      name: 'check-bom --all',
      cmd: process.execPath,
      args: ['scripts/check-bom.mjs', '--all'],
    },
    'node scripts/build/gen-third-party-notices.mjs --check': {
      name: 'gen-third-party-notices --check',
      cmd: process.execPath,
      args: ['scripts/build/gen-third-party-notices.mjs', '--check'],
    },
    'node scripts/build/gen-model-reference.mjs --check': {
      name: 'gen-model-reference --check',
      cmd: process.execPath,
      args: ['scripts/build/gen-model-reference.mjs', '--check'],
    },
    'node scripts/check-open-source.mjs': {
      name: 'check-open-source',
      cmd: process.execPath,
      args: ['scripts/check-open-source.mjs'],
    },
    'npm run typecheck': {
      name: 'typecheck',
      cmd: npmBin,
      args: ['run', 'typecheck'],
    },
    'npm run lint': {
      name: 'lint',
      cmd: npmBin,
      args: ['run', 'lint'],
    },
    'npm run build': {
      name: 'build',
      cmd: npmBin,
      args: ['run', 'build'],
    },
    'npm run build:cli': {
      name: 'build:cli',
      cmd: npmBin,
      args: ['run', 'build:cli'],
    },
  };

  if (Object.hasOwn(exactAllowlist, rawRun)) {
    return { ...exactAllowlist[rawRun], declaredRun: rawRun, isVitest: false };
  }

  const vitestMatch = /^npx vitest run (.+) --config vitest\.config\.ts$/.exec(rawRun);
  if (vitestMatch) {
    const files = vitestMatch[1].trim().split(/\s+/).filter(Boolean);
    assert.ok(files.length > 0, 'CI vitest 步骤未声明任何测试文件');
    const unique = new Set();
    for (const f of files) {
      assert.ok(SAFE_TEST_FILE_RE.test(f) && !f.includes('..'), `CI vitest 包含非法测试文件路径：${f}`);
      assert.ok(!unique.has(f), `CI vitest 包含重复测试文件：${f}`);
      unique.add(f);
      assert.ok(fs.existsSync(path.join(cloneDir, f)), `CI vitest 声明的测试文件不存在：${f}`);
    }
    return {
      name: `vitest (${files.length} CI files)`,
      cmd: npxBin,
      args: ['vitest', 'run', ...files, '--config', 'vitest.config.ts', '--reporter=json', `--outputFile.json=${vitestJsonOut}`],
      declaredRun: rawRun,
      isVitest: true,
      declaredTestFiles: files,
    };
  }

  throw new Error(`发现未经白名单审查的 CI 命令步骤，拒绝执行：${rawRun}`);
}
