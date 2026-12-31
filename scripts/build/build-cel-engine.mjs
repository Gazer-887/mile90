import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve, dirname, basename } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// 再生 vendored CEL bundle。从项目根执行；上游包目录只作为显式输入，不承载构建脚本或 cwd。
// 用法：node scripts/build/build-cel-engine.mjs <cel-js@8.0.0 包目录> [rolldown 入口]
// 产物：src/shared/model-config/vendor/cel-engine.mjs 与 cel-engine.LICENSE.txt
// 升级上游版本后必须全量运行 tests/model-config/ 契约测试再提交。
const scriptDir = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(scriptDir, '..', '..');
assert.equal(resolve(process.cwd()).toLowerCase(), projectRoot.toLowerCase(), '请从项目根执行');
if (!process.argv[2]) {
  console.error('用法：node scripts/build/build-cel-engine.mjs <cel-js@8.0.0 包目录> [rolldown 入口]');
  console.error('上游包目录可经 npm pack @marcbachmann/cel-js@8.0.0 解包获得；不承载构建脚本或 cwd。');
  process.exit(2);
}
const celRoot = resolve(process.argv[2]);
const bundlerEntry = resolve(process.argv[3] ?? `${projectRoot}/node_modules/rolldown/dist/index.mjs`);
const output = `${projectRoot}/src/shared/model-config/vendor/cel-engine.mjs`;
const pkg = JSON.parse(await readFile(resolve(celRoot, 'package.json'), 'utf8'));
assert.equal(pkg.name, '@marcbachmann/cel-js');
assert.equal(pkg.version, '8.0.0');
assert.equal(pkg.license, 'MIT');
const { rolldown } = await import(pathToFileURL(bundlerEntry).href);
function replaceOnce(code, old, replacement) {
  assert.equal(code.split(old).length, 2, `上游代码锚点不唯一：${old.slice(0, 80)}`);
  return code.replace(old, replacement);
}
const build = await rolldown({
  input: resolve(celRoot, 'lib/evaluator.js'),
  platform: 'browser',
  treeshake: true,
  plugins: [{
    name: 'restricted-cel-json-literals-and-unary-plus',
    transform(code, id) {
      if (dirname(id).replaceAll('\\', '/').toLowerCase() !== resolve(celRoot, 'lib').replaceAll('\\', '/').toLowerCase() || basename(id) !== 'parser.js') return null;
      // 继续使用原始 Lexer/Parser；在 BigInt 转换前校验 JSON 数值语法和安全整数。
      code = replaceOnce(code, 'const value = Number(this.input.substring(start, end))', `let value
    try { value = JSON.parse(this.input.substring(start, end)) } catch { throw parseError('invalid_number', 'Only JSON numbers are allowed', {pos: start, start, end, input: this.input}) }
    if (typeof value !== 'number' || (Number.isInteger(value) && !Number.isSafeInteger(value))) throw parseError('unsafe_integer', 'Unsafe JSON integer', {pos: start, start, end, input: this.input})`);
      code = replaceOnce(code, 'const string = this.input.substring(start, end)', `const string = this.input.substring(start, end)
    let jsonValue
    try { jsonValue = JSON.parse(string) } catch { throw parseError('invalid_number', 'Only JSON numbers are allowed', {pos: start, start, end, input: this.input}) }
    if (isHex || unsigned === 'u' || unsigned === 'U' || typeof jsonValue !== 'number' || !Number.isSafeInteger(jsonValue)) throw parseError('unsafe_integer', 'Only safe JSON integers are allowed', {pos: start, start, end, input: this.input})`);
      // CEL 原生没有一元 +；在真实语法产生式中将其降为两次类型严格的一元 -。
      code = replaceOnce(code, 'parseUnary() {\n    if (this.type === TOKEN.NOT)', `parseUnary() {
    if (!this.maxDepthRemaining--) this.#limitExceeded('maxDepth')
    try { return this.parseRestrictedUnary() } finally { this.maxDepthRemaining++ }
  }

  parseRestrictedUnary() {
    if (this.type === TOKEN.PLUS) {
      const pos = this.#advanceToken()
      return this.#unaryNode(pos, OPS.unaryMinus, this.#unaryNode(pos, OPS.unaryMinus, this.parseUnary()))
    }
    if (this.type === TOKEN.NOT)`);
      return { code, map: null };
    },
  }],
});
const result = await build.generate({ format: 'es', minify: false, sourcemap: false });
assert.equal(result.output.length, 1, '必须生成单个离线 bundle');
const chunk = result.output[0];
assert.equal(chunk.type, 'chunk');
assert.equal(chunk.imports.length, 0, 'bundle 不能引用外部模块');
assert.equal(chunk.dynamicImports.length, 0);
assert.ok(!/\beval\s*\(|\bnew\s+Function\s*\(/.test(chunk.code), '禁止动态 JS 求值');
const notice = '/*! @marcbachmann/cel-js 8.0.0, MIT. https://github.com/marcbachmann/cel-js — license: ./cel-engine.LICENSE.txt */\n';
await writeFile(output, notice + chunk.code, 'utf8');
const license = await readFile(resolve(celRoot, 'LICENSE'), 'utf8');
await writeFile(`${projectRoot}/src/shared/model-config/vendor/cel-engine.LICENSE.txt`, `Upstream package: @marcbachmann/cel-js\nVersion: 8.0.0\nSource: https://github.com/marcbachmann/cel-js\nNPM: https://www.npmjs.com/package/@marcbachmann/cel-js/v/8.0.0\nLocal modifications: numeric literal guards and unary-plus production at bundle time; restricted AST policy lives in ../cel-mapping.ts.\n\n${license}`, 'utf8');
await build.close();
console.log(JSON.stringify({ output, bytes: Buffer.byteLength(notice + chunk.code), upstream: `${pkg.name}@${pkg.version}`, imports: chunk.imports }, null, 2));