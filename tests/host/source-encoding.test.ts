import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';

/**
 * 源码编码门禁：`src/` 与 `tests/` 下的 ts/tsx **必须是纯净 UTF-8（无 BOM）**。
 *
 * 为什么需要这条门禁（实测事故，非理论风险）：2026-11-21 全仓普查发现 **27 个文件带 BOM**
 * （EF BB BF），其中 6 个是 M4 团队批次经手的。此前没有任何自动化检查覆盖这一层——
 * 复核只能靠手工抽查几个文件的首字节，抽查覆盖不到全仓，于是「手工验过的绿」放过了其余 20 多个。
 *
 * BOM 的实际危害：
 * 1. 违反工程规范（新建/写入文件统一纯净 UTF-8 无 BOM）；
 * 2. 进 diff 时表现为 `-import {` / `+<BOM>import {`，污染 blame、干扰精准提交的差异审查；
 * 3. 个别工具链（shebang 脚本、拼接产物、按字节比对的基线）会把 BOM 当内容处理。
 *
 * 判据只读首三字节，不解析内容：编码问题与代码语义无关，用全文正则反而会漏掉
 * 「BOM 后面紧跟注释」这类形态。
 */

// 与仓库既有测试同口径用 process.cwd()（vitest 从仓库根启动）：
// 本项目测试走 ESM，`__dirname` 在 ESM 下不存在，用它会在运行时直接抛错。
const REPO_ROOT = process.cwd();
const SCAN_ROOTS = ['src', 'tests'];
const SCAN_EXTENSIONS = new Set(['.ts', '.tsx']);
const BOM = [0xef, 0xbb, 0xbf];

/** 递归收集待检文件（跳过依赖与产物目录，避免扫 node_modules 拖慢门禁）。 */
function collectSourceFiles(dir: string, out: string[]): void {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'out' || entry.name === 'dist') continue;
      collectSourceFiles(full, out);
      continue;
    }
    if (entry.isFile() && SCAN_EXTENSIONS.has(path.extname(entry.name))) {
      out.push(full);
    }
  }
}

function hasBom(file: string): boolean {
  // 只读前 3 字节：整文件读入对大文件是无谓开销，且门禁只关心开头。
  const fd = fs.openSync(file, 'r');
  try {
    const head = Buffer.alloc(3);
    const read = fs.readSync(fd, head, 0, 3, 0);
    return read === 3 && head[0] === BOM[0] && head[1] === BOM[1] && head[2] === BOM[2];
  } finally {
    fs.closeSync(fd);
  }
}

test('src/ 与 tests/ 的 ts/tsx 一律无 UTF-8 BOM', () => {
  const files: string[] = [];
  for (const root of SCAN_ROOTS) {
    const dir = path.join(REPO_ROOT, root);
    if (fs.existsSync(dir)) collectSourceFiles(dir, files);
  }
  // 前提校准：扫描必须真的扫到大量文件。若根路径算错导致 files 为空，
  // 下面的 offenders 断言会恒真通过 —— 那正是「门禁看起来绿其实没执行」的假绿。
  expect(files.length).toBeGreaterThan(100);

  const offenders = files.filter(hasBom).map((file) => path.relative(REPO_ROOT, file).replace(/\\/g, '/'));
  expect(
    offenders,
    '以下文件带 UTF-8 BOM，请**按字节**剥掉开头三字节（不要用文本往返，那会顺带改写行尾）：\n' +
      '  const buf = fs.readFileSync(f); fs.writeFileSync(f, buf.subarray(3));\n' +
      offenders.join('\n'),
  ).toEqual([]);
});

test('BOM 判别器本身有效：造一个带 BOM 的临时文件必须被抓到', () => {
  // 反证：若 hasBom 恒返回 false（例如读字节写错），上一条会永远绿。
  // 这里用已知带 BOM / 已知无 BOM 的两个样本校准判别器。
  const dir = fs.mkdtempSync(path.join(REPO_ROOT, '.bom-probe-'));
  try {
    const withBom = path.join(dir, 'with.ts');
    const withoutBom = path.join(dir, 'without.ts');
    fs.writeFileSync(withBom, Buffer.concat([Buffer.from(BOM), Buffer.from('export const a = 1;\n', 'utf8')]));
    fs.writeFileSync(withoutBom, 'export const a = 1;\n', 'utf8');
    expect(hasBom(withBom)).toBe(true);
    expect(hasBom(withoutBom)).toBe(false);
    // 边界：不足 3 字节的文件不该被误判成带 BOM
    const tiny = path.join(dir, 'tiny.ts');
    fs.writeFileSync(tiny, 'a', 'utf8');
    expect(hasBom(tiny)).toBe(false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});