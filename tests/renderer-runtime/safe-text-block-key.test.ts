import { describe, expect, it } from 'vitest';
import { computeBlockKeys } from '../../src/renderer/src/components/common/SafeTextRenderer.js';
import type { MarkdownBlock } from '../../src/renderer/src/components/common/markdown-parse.js';

function code(lang: string, body: string): MarkdownBlock {
  return { kind: 'code', lang, code: body };
}

function paragraph(text: string): MarkdownBlock {
  return { kind: 'paragraph', tokens: [{ kind: 'text', text }] };
}

describe('D8 代码块稳定 key（换行/复制状态不因重解析被重置）', () => {
  it('同一段内容重复解析得到同一组 key', () => {
    const blocks = [paragraph('前言'), code('ts', 'const a = 1;'), paragraph('结尾')];
    expect(computeBlockKeys(blocks)).toEqual(computeBlockKeys([...blocks]));
  });

  it('在前面插入新块后，原有块的 key 不变（不能按索引认块）', () => {
    const before = [paragraph('前言'), code('ts', 'print("hi")')];
    const after = [code('json', '{"x":1}'), paragraph('前言'), code('ts', 'print("hi")')];
    const keysBefore = computeBlockKeys(before);
    const keysAfter = computeBlockKeys(after);
    // 原「前言」与代码块在 after 里分别是第 1、2 个
    expect(keysAfter[1]).toBe(keysBefore[0]);
    expect(keysAfter[2]).toBe(keysBefore[1]);
    // 新插入的块有自己的 key
    expect(keysAfter[0]).not.toBe(keysAfter[1]);
    expect(keysAfter[0]).not.toBe(keysAfter[2]);
  });

  it('块位置移动时 key 跟随内容而不是位置', () => {
    const a = paragraph('甲');
    const b = code('ts', 'shared code');
    const keys1 = computeBlockKeys([a, b]);
    const keys2 = computeBlockKeys([b, a]);
    expect(keys2[0]).toBe(keys1[1]);
    expect(keys2[1]).toBe(keys1[0]);
  });

  it('两个完全相同的代码块仍然各自独立（按出现序区分）', () => {
    const same = code('ts', 'print("same")');
    const keys = computeBlockKeys([same, { ...same }]);
    expect(keys[0]).not.toBe(keys[1]);
  });

  it('代码内容变化会换 key（流式增长时允许重建）', () => {
    const short = code('ts', 'pri');
    const long = code('ts', 'print("hello")');
    expect(computeBlockKeys([short])[0]).not.toBe(computeBlockKeys([long])[0]);
  });
});
