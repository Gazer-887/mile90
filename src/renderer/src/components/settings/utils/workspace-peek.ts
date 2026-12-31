import { useEffect, useState, useSyncExternalStore } from 'react';
import type { AppSettings } from '@renderer/types/bridge';

/**
 * 「按住透视工作区」的跨组件信号（R24）。
 *
 * 外观页只能控制自己的内容，而透视需要让整个设置浮层暂时退场。
 * 用一份极小的订阅表把「按住中」传给 `SettingsOverlay`，避免为了一个交互
 * 把浮层状态一路 prop 透传到七层之外；也避免用全局 CSS 类去猜浮层结构。
 */

const listeners = new Set<(peeking: boolean) => void>();
const settingsListeners = new Set<() => void>();
let peeking = false;
let previewSettings: AppSettings | null = null;

export function setWorkspacePeek(next: boolean, settings?: AppSettings | null): void {
  const nextSettings = next ? settings ?? null : null;
  const changed = peeking !== next || previewSettings !== nextSettings;
  peeking = next;
  previewSettings = nextSettings;
  if (!changed) return;
  for (const listener of listeners) listener(next);
  for (const listener of settingsListeners) listener();
}

export function isWorkspacePeeking(): boolean {
  return peeking;
}

function subscribeSettings(listener: () => void): () => void {
  settingsListeners.add(listener);
  return () => { settingsListeners.delete(listener); };
}

/** 透视期的外观草稿；工作台只消费它，不写回 settings。 */
export function useWorkspacePeekSettings(): AppSettings | null {
  return useSyncExternalStore(subscribeSettings, () => previewSettings, () => null);
}

export function useWorkspacePeek(): boolean {
  const [value, setValue] = useState(isWorkspacePeeking);
  useEffect(() => {
    listeners.add(setValue);
    // 订阅前可能已经进入按住态：先对齐一次，避免首帧漏掉。
    setValue(isWorkspacePeeking());
    return () => {
      listeners.delete(setValue);
    };
  }, []);
  return value;
}

/** 浮层卸载/关闭时兜底复位，防止「按住中」状态泄漏到下一次打开。 */
export function resetWorkspacePeek(): void {
  setWorkspacePeek(false);
}