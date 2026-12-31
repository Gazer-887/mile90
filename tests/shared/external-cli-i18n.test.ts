import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import zhExternalCli from '../../src/shared/i18n/locales/zh-CN/external-cli.js';
import enExternalCli from '../../src/shared/i18n/locales/en-US/external-cli.js';
import {
  enExternalCli as enExport,
  externalCliMessage,
  formatExternalCliMessage,
  te,
  zhExternalCli as zhExport,
} from '../../src/shared/i18n/external-cli.js';
import { getLocale, setActiveLocale } from '../../src/shared/i18n/index.js';

const CJK = /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af\u3000-\u303f]/u;

function placeholders(value: string): string[] {
  return [...new Set(Array.from(value.matchAll(/\{([A-Za-z0-9_]+)\}/g), (match) => match[1]!))].sort();
}

describe('外援文案模块', () => {
  it('中英逐键配对：键集合完全一致', () => {
    const zhKeys = Object.keys(zhExternalCli).sort();
    const enKeys = Object.keys(enExternalCli).sort();
    expect(enKeys).toEqual(zhKeys);
  });

  it('每条文案的占位符集合一致', () => {
    for (const key of Object.keys(zhExternalCli) as Array<keyof typeof zhExternalCli>) {
      expect(placeholders(enExternalCli[key]), `placeholder mismatch on ${key}`)
        .toEqual(placeholders(zhExternalCli[key]));
    }
  });

  it('en-US 词典源文件零 CJK', () => {
    const path = 'src/shared/i18n/locales/en-US/external-cli.ts';
    const raw = fs.readFileSync(path, 'utf8');
    expect(raw).not.toMatch(CJK);
    for (const value of Object.values(enExternalCli)) {
      expect(value).not.toMatch(CJK);
    }
  });

  it('te() 跟随激活语言并替换占位符', () => {
    expect(getLocale()).toBe('zh-CN');
    expect(te('statusRunning')).toBe('运行中');
    expect(te('diffTitle', { count: 3 })).toBe('变更文件（3）');
    expect(te('completionSummary', { name: 'Claude', status: '已完成', duration: '2s', tokens: '10' }))
      .toBe('外援 Claude：已完成，用时 2s，单次 10 tokens。');

    setActiveLocale('en-US');
    try {
      expect(te('statusRunning')).toBe('Running');
      expect(te('diffTitle', { count: 3 })).toBe('Changed files (3)');
    } finally {
      setActiveLocale('zh-CN');
    }
  });

  it('缺省占位符保持原样，不把 {name} 吞成 undefined', () => {
    expect(formatExternalCliMessage('hi {name}')).toBe('hi {name}');
    expect(formatExternalCliMessage('hi {name}', { name: 'x' })).toBe('hi x');
    expect(formatExternalCliMessage('hi {name}', { other: 'y' })).toBe('hi {name}');
  });

  it('两本字典都从辅助模块原样导出，供主字典挂接', () => {
    expect(zhExport).toBe(zhExternalCli);
    expect(enExport).toBe(enExternalCli);
    expect(externalCliMessage('en-US', 'badgeExternal')).toBe(enExternalCli.badgeExternal);
    expect(externalCliMessage('zh-CN', 'badgeExternal')).toBe(zhExternalCli.badgeExternal);
  });
});