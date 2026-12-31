#!/usr/bin/env node
/**
 * 由 model-reference.json 生成 model-reference.ts（TS 常量产物）。
 *
 * 为什么不用 JSON 模块动态导入：`import('./x.json', { with: { type: 'json' } })`
 * 在 Vite dev server 下会以 text/javascript MIME 返回 JSON，触发
 * 「Expected a JSON module script」使渲染层整体加载失败；打包模式恰好能过，
 * 于是这个缺陷只在开发迭代时暴露。改为构建期 TS 常量后三端一致。
 *
 * 用法：node scripts/build/gen-model-reference.mjs [--check]
 *   --check 只校验 TS 是否与 JSON 同步（不一致则退出码 1），不改文件。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(scriptDir, '..', '..');
const dir = path.join(rootDir, 'src', 'shared', 'model-config');
const jsonPath = path.join(dir, 'model-reference.json');
const tsPath = path.join(dir, 'model-reference.ts');

const checkOnly = process.argv.includes('--check');
const raw = fs.readFileSync(jsonPath, 'utf8');
const data = JSON.parse(raw);
const header = `/**
 * 九十里路公开模型参考数据（mile90-public-reference，revision ${data.revision}）——
 * 由 model-reference.json 生成，请勿手改；改数据请改 JSON 后重新生成。
 * 来源为各模型厂商公开 API 文档（详见 model-reference.json 的 sources）。
 */
export default ${JSON.stringify(data)} as const;
`;

if (checkOnly) {
  const current = fs.existsSync(tsPath) ? fs.readFileSync(tsPath, 'utf8') : '';
  if (current !== header) {
    console.error(
      '[gen-model-reference] model-reference.ts 与 JSON 不同步，请运行：node scripts/build/gen-model-reference.mjs',
    );
    process.exit(1);
  }
  console.log('[gen-model-reference] 已同步。');
  process.exit(0);
}

fs.writeFileSync(tsPath, header, 'utf8');
console.log(
  `[gen-model-reference] 已生成 model-reference.ts（${header.length} 字节，源 JSON ${raw.length} 字节）。`,
);
