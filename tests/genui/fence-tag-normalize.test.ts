import { describe, expect, it } from 'vitest';
import { normalizeGenuiTagBlocks } from '../../src/shared/genui/shared/fence-language.js';

describe('T-5 dsh-ui 标签容错归一', () => {
  it('成对标签转成标准围栏', () => {
    const input = [
      '先看这段：',
      '<dsh-ui>',
      '{"title":"示例","items":[{"type":"text","content":"hi"}]}',
      '</dsh-ui>',
      '后面还有正文。',
    ].join('\n');
    const normalized = normalizeGenuiTagBlocks(input);
    expect(normalized).toContain('```dsh-ui');
    expect(normalized).not.toContain('<dsh-ui>');
    expect(normalized).toContain('后面还有正文。');
  });

  it('单个行内提及不误吞；无标签文本原样返回', () => {
    expect(normalizeGenuiTagBlocks('提到 <dsh-ui> 但不成对')).toBe(
      '提到 <dsh-ui> 但不成对',
    );
    const plain = '普通正文';
    expect(normalizeGenuiTagBlocks(plain)).toBe(plain);
  });
});