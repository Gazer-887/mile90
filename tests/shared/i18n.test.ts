import { afterEach, describe, expect, it } from 'vitest';
import {
  getLocale,
  resolveLocale,
  setActiveLocale,
  subscribeLocale,
  t,
  translate,
} from '../../src/shared/i18n/index.js';

afterEach(() => setActiveLocale('zh-CN'));

describe('shared i18n', () => {
  it('defaults to Chinese when no system locale is available', () => {
    expect(getLocale()).toBe('zh-CN');
    expect(resolveLocale()).toBe('zh-CN');
    expect(resolveLocale('auto')).toBe('zh-CN');
    expect(resolveLocale('auto', '  ')).toBe('zh-CN');
  });

  it('uses the provided system locale only for the automatic preference', () => {
    expect(resolveLocale('auto', 'ZH')).toBe('zh-CN');
    expect(resolveLocale('auto', ' zh-Hant-TW ')).toBe('zh-CN');
    expect(resolveLocale('auto', 'en-GB')).toBe('en-US');
    expect(resolveLocale('auto', 'ja-JP')).toBe('en-US');
    expect(resolveLocale('zh-CN', 'en-GB')).toBe('zh-CN');
    expect(resolveLocale('en-US', 'zh-CN')).toBe('en-US');
  });

  it('reads brand, slogan and language choices in both locales', () => {
    expect(t('common.brandName')).toBe('九十里路');
    expect(t('common.brandSlogan')).toBe('一切都会越来越好');
    expect(t('settings.language')).toBe('语言');
    expect(t('settings.languageAuto')).toBe('跟随系统');
    expect(t('settings.languageZhCN')).toBe('简体中文');
    expect(t('settings.languageEnUS')).toBe('English');

    setActiveLocale('en-US');
    expect(t('common.brandName')).toBe('Mile90');
    expect(t('common.brandSlogan')).toBe('Everything will get better');
    expect(t('settings.language')).toBe('Language');
    expect(t('settings.languageAuto')).toBe('Follow system');
    expect(t('settings.languageZhCN'), '英文界面中文语言名用自称').toBe('简体中文');
    expect(t('settings.languageEnUS')).toBe('English');

    expect(translate('zh-CN', 'common.brandName')).toBe('九十里路');
    expect(getLocale()).toBe('en-US');
  });

  it('notifies subscribers after switching and stops when they unsubscribe', () => {
    const snapshots: string[] = [];
    const unsubscribe = subscribeLocale(() => snapshots.push(`${getLocale()}: ${t('common.brandName')}`));
    try {
      setActiveLocale('en-US');
      setActiveLocale('en-US');
      setActiveLocale('zh-CN');
      expect(snapshots).toEqual(['en-US: Mile90', 'zh-CN: 九十里路']);
    } finally {
      unsubscribe();
    }

    setActiveLocale('en-US');
    expect(t('common.brandName')).toBe('Mile90');
    expect(snapshots).toHaveLength(2);
  });
});
