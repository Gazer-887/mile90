import { sanitizeWindowBounds, type WindowBounds } from '../shared/workbench-window.js';

/** 显示器工作区矩形（与 Electron Display.workArea 结构对齐）。 */
export interface DisplayWorkAreaLike {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DisplayLike {
  workArea: DisplayWorkAreaLike;
}

/** Electron screen 模块的最小抽象，便于单测注入多屏与缩放场景。 */
export interface ScreenLike {
  getAllDisplays(): DisplayLike[];
  getPrimaryDisplay(): DisplayLike;
  getDisplayMatching?(rect: DisplayWorkAreaLike): DisplayLike;
}

/** Electron BrowserWindow 的最小状态读取抽象。 */
export interface WindowStateSourceLike {
  isDestroyed(): boolean;
  isMaximized(): boolean;
  isMinimized(): boolean;
  getBounds(): WindowBounds;
  getNormalBounds?(): WindowBounds;
}

export interface CapturedWindowState {
  bounds: WindowBounds;
  maximized: boolean;
}

function intersectionArea(a: WindowBounds, b: DisplayWorkAreaLike): number {
  const left = Math.max(a.x, b.x);
  const top = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  if (right <= left || bottom <= top) return 0;
  return (right - left) * (bottom - top);
}

function pickBestIntersectingDisplay(
  bounds: WindowBounds,
  displays: readonly DisplayLike[],
): DisplayLike | undefined {
  let best: DisplayLike | undefined;
  let bestArea = 0;
  for (const display of displays) {
    const area = intersectionArea(bounds, display.workArea);
    if (area > bestArea) {
      bestArea = area;
      best = display;
    }
  }
  return best;
}

/**
 * 采集窗口当前应持久化的「正常态位置尺寸 + 是否最大化」。
 *
 * 为什么不能在最大化或最小化时直接保存 getBounds()：
 * - 最大化时 getBounds() 返回铺满屏幕的外框（会丢失用户原本的正常态宽高，还原时缩不回去）；
 * - 最小化时 Windows 下 getBounds() 会变成 (-32000, -32000)，且部分平台 isMaximized() 会误报 false。
 */
export function captureWindowState(
  win: WindowStateSourceLike,
  previousMaximized = false,
): CapturedWindowState | null {
  if (win.isDestroyed()) return null;
  const maximized = win.isMaximized();
  const minimized = win.isMinimized();
  const raw =
    maximized || minimized
      ? typeof win.getNormalBounds === 'function'
        ? win.getNormalBounds()
        : win.getBounds()
      : win.getBounds();
  const bounds = sanitizeWindowBounds(raw);
  if (!bounds) return null;
  return {
    bounds,
    maximized: maximized ? true : minimized ? previousMaximized : false,
  };
}

/**
 * 在无持久化 bounds 时按主屏工作区裁剪默认窗口宽高，避免小屏或高 DPI 缩放下首次启动即溢出。
 */
export function resolveDefaultWindowSize(
  defaultWidth: number,
  defaultHeight: number,
  screenApi: ScreenLike,
): { width: number; height: number } {
  try {
    const area = screenApi.getPrimaryDisplay()?.workArea;
    if (!area || area.width <= 0 || area.height <= 0) {
      return { width: defaultWidth, height: defaultHeight };
    }
    return {
      width: Math.min(defaultWidth, Math.max(1, Math.round(area.width))),
      height: Math.min(defaultHeight, Math.max(1, Math.round(area.height))),
    };
  } catch {
    return { width: defaultWidth, height: defaultHeight };
  }
}

/**
 * 将持久化的窗口 bounds 钳位到当前可用显示器工作区内。
 *
 * 处理两类现实退化：
 * 1. 外接屏已拔掉，原坐标与任何现有显示器都不相交 → 缩放到主屏工作区以内并居中；
 * 2. 显示器还在但 DPI 缩放切换 / 任务栏变化导致宽高或边缘越界 → 调 `getDisplayMatching`
 *    取得所属工作区，限制宽高不超过工作区，并把 x/y 拉回工作区（保证顶栏标题栏可达）。
 */
export function clampBoundsToWorkArea(
  bounds: WindowBounds | null,
  screenApi: ScreenLike,
): WindowBounds | null {
  if (!bounds) return null;
  const displays = screenApi.getAllDisplays();
  if (displays.length === 0) return bounds;

  const hasIntersection = displays.some(
    (display) => intersectionArea(bounds, display.workArea) > 0,
  );
  if (!hasIntersection) {
    const primary = screenApi.getPrimaryDisplay().workArea;
    const maxWidth = Math.max(1, Math.round(primary.width));
    const maxHeight = Math.max(1, Math.round(primary.height));
    const width = Math.min(bounds.width, maxWidth);
    const height = Math.min(bounds.height, maxHeight);
    return {
      x: Math.round(primary.x) + Math.max(0, Math.round((maxWidth - width) / 2)),
      y: Math.round(primary.y) + Math.max(0, Math.round((maxHeight - height) / 2)),
      width,
      height,
    };
  }

  let matched: DisplayLike | undefined;
  if (typeof screenApi.getDisplayMatching === 'function') {
    try {
      matched = screenApi.getDisplayMatching(bounds);
    } catch {
      matched = undefined;
    }
  }
  if (!matched || intersectionArea(bounds, matched.workArea) === 0) {
    matched = pickBestIntersectingDisplay(bounds, displays) ?? screenApi.getPrimaryDisplay();
  }

  const area = matched.workArea;
  const areaX = Math.round(area.x);
  const areaY = Math.round(area.y);
  const maxWidth = Math.max(1, Math.round(area.width));
  const maxHeight = Math.max(1, Math.round(area.height));
  const width = Math.min(bounds.width, maxWidth);
  const height = Math.min(bounds.height, maxHeight);
  const x = Math.min(Math.max(bounds.x, areaX), areaX + maxWidth - width);
  const y = Math.min(Math.max(bounds.y, areaY), areaY + maxHeight - height);
  return { x, y, width, height };
}
