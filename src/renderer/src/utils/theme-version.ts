import { useSyncExternalStore } from 'react';

export function buildEffectiveThemeSignature(input: {
  effectiveTheme: 'light' | 'dark' | 'custom';
  resolvedBaseTheme: 'light' | 'dark';
  accentColor: string | null;
  surfaceColor: string | null;
  foregroundColor: string | null;
  surfaceOpacity: number;
  packId: string;
  fontFamily: string | null;
  monoFontFamily: string | null;
  fontSize: number;
  reducedMotion: boolean;
  wallpaperActive: boolean;
}): string {
  return JSON.stringify([
    input.effectiveTheme, input.resolvedBaseTheme, input.accentColor,
    input.surfaceColor, input.foregroundColor, input.surfaceOpacity, input.packId,
    input.fontFamily, input.monoFontFamily, input.fontSize, input.reducedMotion, input.wallpaperActive,
  ]);
}

// 版本只在当前渲染进程内比较，各窗口收到设置广播后独立应用。
let version = 0;
let lastSignature = '';
const listeners = new Set<() => void>();

export function getEffectiveThemeVersion(): number {
  return version;
}

export function subscribeEffectiveThemeVersion(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function notifyEffectiveThemeApplied(root: HTMLElement, signature: string): number {
  // 预览容器等非文档根只写局部样式，不推进全局版本或覆盖去重签名，避免主窗终端漏刷。
  const docRoot = root.ownerDocument?.documentElement ??
    (typeof document !== 'undefined' ? document.documentElement : undefined);
  if (docRoot && root !== docRoot) return version;
  if (version && signature === lastSignature) return version;
  lastSignature = signature;
  root.dataset.themeVersion = String(++version);
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      // 单个消费者异常不应中断其他已挂载终端的刷新。
    }
  }
  return version;
}

export function useEffectiveThemeVersion(): number {
  return useSyncExternalStore(subscribeEffectiveThemeVersion, getEffectiveThemeVersion, getEffectiveThemeVersion);
}

export function __resetEffectiveThemeVersionForTests(): void {
  listeners.clear();
  version = 0;
  lastSignature = '';
}
