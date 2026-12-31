import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';

const moduleUrl = new URL('../../out/core/memory/ace-eval.js', import.meta.url);
if (!existsSync(moduleUrl)) {
  console.error('缺少离线评测模块，请先运行 npm run build');
  process.exitCode = 1;
} else {
  const { runAceReliabilityEval, renderAceEvalReportMarkdown } = await import(moduleUrl.href);
  const report = await runAceReliabilityEval();
  const directory = new URL('../../evidence/ace/', import.meta.url);
  await mkdir(directory, { recursive: true });
  await writeFile(new URL('评测报告.md', directory), renderAceEvalReportMarkdown(report), 'utf8');
  const arms = Object.fromEntries(Object.entries(report.arms).map(([name, metrics]) => [
    name, Object.fromEntries(Object.entries(metrics).filter(([key]) =>
      key.endsWith('Rate') || key.endsWith('Precision') ||
      ['sampleCount', 'legalPromotedCount', 'avgInjectedChars', 'estimatedInjectedTokens', 'durationMs'].includes(key))),
  ]));
  console.log(JSON.stringify({ version: report.version, maxChars: report.maxChars, arms }));
}
