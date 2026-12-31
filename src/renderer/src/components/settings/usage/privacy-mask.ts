import React from 'react';

/**
 * 轻量隐私 / 演示遮罩（`M14`）。
 *
 * 目标不是加密，而是截图、录屏和共享屏幕时不让本机绝对路径、会话标题、
 * 自定义 BaseURL 与具体金额出现在画面上。所有函数都是纯函数，开启时返回
 * 固定字符，便于测试和视觉对齐；关闭时原样返回。
 */
export const PRIVACY_MASK = '••••••';
export const PRIVACY_MASK_PATH = '••••\\••••';
export const PRIVACY_MASK_URL = 'https://••••••';
export const PRIVACY_MASK_MONEY = '••••';

export function maskPath(value: string | null | undefined, enabled: boolean): string {
  if (!value) return value ?? '';
  if (!enabled) return value;
  const drive = /^[A-Za-z]:[\\/]/.exec(value)?.[0];
  return drive ? `${drive.slice(0, 2)}\\••••\\••••` : PRIVACY_MASK_PATH;
}

export function maskSessionTitle(value: string | null | undefined, enabled: boolean): string {
  if (!value) return value ?? '';
  return enabled ? PRIVACY_MASK : value;
}

export function maskBaseUrl(value: string | null | undefined, enabled: boolean): string {
  if (!value) return value ?? '';
  if (!enabled) return value;
  return /^https?:\/\//i.test(value) ? PRIVACY_MASK_URL : PRIVACY_MASK;
}

export function maskMoney(value: string | null | undefined, enabled: boolean): string {
  if (!value) return value ?? '';
  return enabled ? PRIVACY_MASK_MONEY : value;
}

export interface PrivacyMask {
  enabled: boolean;
  path: (value: string | null | undefined) => string;
  title: (value: string | null | undefined) => string;
  baseUrl: (value: string | null | undefined) => string;
  money: (value: string | null | undefined) => string;
}

export function createPrivacyMask(enabled: boolean): PrivacyMask {
  return {
    enabled,
    path: (value) => maskPath(value, enabled),
    title: (value) => maskSessionTitle(value, enabled),
    baseUrl: (value) => maskBaseUrl(value, enabled),
    money: (value) => maskMoney(value, enabled),
  };
}

/**
 * 应用根节点注入一次，设置页、侧栏、头部与会话行都能直接读取，
 * 不必把 `privacyMaskEnabled` 沿十几层组件逐级透传。
 */
export const PrivacyMaskContext = React.createContext<PrivacyMask>(createPrivacyMask(false));

// 本文件保持 `.ts`（纯辅助函数便于单测），因此用 createElement 而不是 JSX。
export const PrivacyMaskProvider: React.FC<{ enabled: boolean; children?: React.ReactNode }> = ({
  enabled,
  children,
}) => React.createElement(PrivacyMaskContext.Provider, { value: createPrivacyMask(enabled) }, children);

export function usePrivacyMask(): PrivacyMask {
  return React.useContext(PrivacyMaskContext);
}