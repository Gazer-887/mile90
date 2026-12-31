import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'vitest';
import referenceTs from '../../src/shared/model-config/model-reference.js';

const modelConfigDir = path.join(process.cwd(), 'src', 'shared', 'model-config');

// 参考数据的 JSON 是真源，TS 模块是生成产物；两者必须逐字节语义一致，
// 否则会出现「改了 JSON 但运行仍用旧 TS」的静默漂移。
test('参考数据 TS 模块与 JSON 真源一致（防生成漂移）', () => {
  const jsonPath = path.join(modelConfigDir, 'model-reference.json');
  const tsPath = path.join(modelConfigDir, 'model-reference.ts');
  assert.ok(fs.existsSync(jsonPath), '缺少 model-reference.json 真源');
  assert.ok(fs.existsSync(tsPath), '缺少 model-reference.ts 生成产物');
  const fromJson = JSON.parse(fs.readFileSync(jsonPath, 'utf8')) as unknown;
  assert.deepEqual(
    JSON.parse(JSON.stringify(referenceTs)),
    fromJson,
    'model-reference.ts 与 model-reference.json 不一致，请重新运行 scripts/build/gen-model-reference.mjs',
  );
});

test('参考数据含来源出处与修订号（可追溯）', () => {
  const data = referenceTs as unknown as {
    revision: number;
    sources: Array<{ id: string; revision?: number }>;
  };
  assert.equal(typeof data.revision, 'number');
  assert.ok(Array.isArray(data.sources) && data.sources.length > 0);
  assert.ok(data.sources.some((s) => typeof s.id === 'string' && s.id.length > 0));
});
