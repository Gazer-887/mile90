import { expect, test } from 'vitest';
import {
  appendFilePathToDraft,
  formatFilePathForDraft,
} from '../../src/renderer/src/components/chat/composer-model.js';

test('formatFilePathForDraft：含空格路径加双引号，普通路径原样保留', () => {
  expect(formatFilePathForDraft('D:\\data\\dump.log')).toBe('D:\\data\\dump.log');
  expect(formatFilePathForDraft(' D:\\my files\\large video.iso ')).toBe(
    '"D:\\my files\\large video.iso"',
  );
  expect(formatFilePathForDraft('"D:\\my files\\already.zip"')).toBe('"D:\\my files\\already.zip"');
});

test('appendFilePathToDraft：空草稿直接写入，已有正文按换行或尾部空白衔接', () => {
  expect(appendFilePathToDraft('', 'D:\\big.zip')).toBe('D:\\big.zip');
  expect(appendFilePathToDraft('请帮我分析这个文件', 'D:\\my dir\\big.zip')).toBe(
    '请帮我分析这个文件\n"D:\\my dir\\big.zip"',
  );
  expect(appendFilePathToDraft('先看这个：\n', 'D:\\first.bin')).toBe('先看这个：\nD:\\first.bin');
});
