import { getContrastForeground } from './format';
import { contrastRatio, mixHex } from './wallpaper';

function clampByte(v: number): number {
  return Math.min(255, Math.max(0, Math.round(v)));
}

function toHex2(v: number): string {
  return clampByte(v).toString(16).padStart(2, '0');
}

function rgbToHexString(r: number, g: number, b: number): string {
  return `#${toHex2(r)}${toHex2(g)}${toHex2(b)}`;
}

function parseAlpha(raw: string | undefined): number {
  if (!raw) return 1;
  const trimmed = raw.trim();
  if (trimmed.endsWith('%')) {
    const pct = Number.parseFloat(trimmed.slice(0, -1));
    return Number.isFinite(pct) ? Math.min(1, Math.max(0, pct / 100)) : 1;
  }
  const num = Number.parseFloat(trimmed);
  return Number.isFinite(num) ? Math.min(1, Math.max(0, num)) : 1;
}

function blendWithBackdrop(hex: string, alpha: number, backdropHex?: string): string | null {
  if (alpha <= 0) return null;
  if (alpha >= 1 || !backdropHex) return hex;
  return mixHex(backdropHex, hex, alpha);
}

/**
 * 将浏览器计算样式返回的 CSS 颜色（#hex / rgb() / rgba() / color(srgb ...)）
 * 归一为标准 6 位小写 HEX；半透明色在提供 backdropHex 时预先合成，保证系统三键底色无缝融入。
 */
export function parseCssColorToHex(rawColor: string, backdropHex?: string): string | null {
  const value = rawColor.trim().toLowerCase();
  if (!value || value === 'transparent' || value === 'none') return null;

  if (value.startsWith('#')) {
    const hex = value.slice(1);
    if (/^[0-9a-f]{3}$/.test(hex)) {
      return `#${hex[0]}${hex[0]}${hex[1]}${hex[1]}${hex[2]}${hex[2]}`;
    }
    if (/^[0-9a-f]{6}$/.test(hex)) {
      return `#${hex}`;
    }
    if (/^[0-9a-f]{8}$/.test(hex)) {
      const solid = `#${hex.slice(0, 6)}`;
      const alpha = Number.parseInt(hex.slice(6, 8), 16) / 255;
      return blendWithBackdrop(solid, alpha, backdropHex);
    }
    return null;
  }

  // rgb(r, g, b) / rgba(r, g, b, a) / rgb(r g b / a)
  const rgbMatch = /^rgba?\(\s*([^)]+)\s*\)$/.exec(value);
  if (rgbMatch && rgbMatch[1]) {
    const inner = rgbMatch[1].trim();
    const [rgbPart, alphaPart] = inner.split('/');
    const channels = (rgbPart ?? '')
      .trim()
      .split(/[\s,]+/)
      .filter(Boolean);
    if (channels.length < 3) return null;
    const parseChannel = (token: string): number => {
      if (token.endsWith('%')) {
        return (Number.parseFloat(token.slice(0, -1)) / 100) * 255;
      }
      return Number.parseFloat(token);
    };
    const r = parseChannel(channels[0]!);
    const g = parseChannel(channels[1]!);
    const b = parseChannel(channels[2]!);
    if (![r, g, b].every(Number.isFinite)) return null;
    const alpha = parseAlpha(alphaPart ?? channels[3]);
    return blendWithBackdrop(rgbToHexString(r, g, b), alpha, backdropHex);
  }

  // color(srgb r g b [/ a]) —— Chromium 对 color-mix(in srgb, ...) 的常见计算结果
  const srgbMatch = /^color\(\s*srgb\s+([^)]+)\s*\)$/.exec(value);
  if (srgbMatch && srgbMatch[1]) {
    const inner = srgbMatch[1].trim();
    const [rgbPart, alphaPart] = inner.split('/');
    const channels = (rgbPart ?? '').trim().split(/\s+/).filter(Boolean);
    if (channels.length < 3) return null;
    const r = Number.parseFloat(channels[0]!) * 255;
    const g = Number.parseFloat(channels[1]!) * 255;
    const b = Number.parseFloat(channels[2]!) * 255;
    if (![r, g, b].every(Number.isFinite)) return null;
    const alpha = parseAlpha(alphaPart);
    return blendWithBackdrop(rgbToHexString(r, g, b), alpha, backdropHex);
  }

  return null;
}

function resolveVarColorFromDom(
  host: HTMLElement,
  cssValue: string,
  backdropHex?: string,
): string | null {
  const direct = parseCssColorToHex(cssValue, backdropHex);
  if (direct) return direct;
  if (typeof document === 'undefined' || !document.body) return null;

  // 若 CSS 自定义属性本身是 var(...) / color-mix(...)，挂到临时探测节点上让浏览器完成颜色求值。
  const probe = document.createElement('div');
  probe.style.position = 'fixed';
  probe.style.visibility = 'hidden';
  probe.style.pointerEvents = 'none';
  probe.style.backgroundColor = cssValue;
  host.appendChild(probe);
  try {
    const computed = window.getComputedStyle(probe).backgroundColor;
    return parseCssColorToHex(computed, backdropHex);
  } finally {
    probe.remove();
  }
}

export function resolveTitleBarOverlayColors(options: {
  resolvedBaseTheme: 'light' | 'dark';
}): { color: string; symbolColor: string } {
  const { resolvedBaseTheme } = options;
  const fallbackCanvas = resolvedBaseTheme === 'dark' ? '#111013' : '#f3efed';
  const fallbackFrame = resolvedBaseTheme === 'dark' ? '#19171c' : '#fcfbfa';

  if (typeof document === 'undefined' || typeof window === 'undefined') {
    return {
      color: fallbackFrame,
      symbolColor: resolvedBaseTheme === 'dark' ? '#f2eeee' : '#1f1c1e',
    };
  }

  const canvasHost =
    document.querySelector<HTMLElement>('.workspace-canvas') ?? document.documentElement;
  const canvasStyle = window.getComputedStyle(canvasHost);
  const rawCanvasProp = canvasStyle.getPropertyValue('--bg-canvas').trim();
  const backdropHex =
    (rawCanvasProp ? resolveVarColorFromDom(canvasHost, rawCanvasProp) : null) ??
    parseCssColorToHex(canvasStyle.backgroundColor) ??
    fallbackCanvas;

  const frameEl = document.querySelector<HTMLElement>(
    '.settings-enter[aria-modal="true"] .window-topbar[data-window-controls]',
  ) ?? document.querySelector<HTMLElement>('.window-topbar[data-window-controls]');
  const frameHex = frameEl
    ? parseCssColorToHex(window.getComputedStyle(frameEl).backgroundColor, backdropHex)
    : null;
  if (!frameHex && frameEl?.closest('.workspace-canvas')) {
    if (document.documentElement.dataset?.hasWallpaper === 'true') {
      // 仅为原生三键保留实色底，避免随图片或视频帧切换符号色。
      const controlsColor = canvasStyle.getPropertyValue('--wallpaper-controls-bg').trim();
      const color = (controlsColor && resolveVarColorFromDom(canvasHost, controlsColor)) || fallbackFrame;
      const darkInk = '#1f1c1e';
      const lightInk = '#f2eeee';
      const symbolColor = contrastRatio(color, darkInk) >= contrastRatio(color, lightInk) ? darkInk : lightInk;
      return { color, symbolColor };
    }
    const surface = frameEl.closest<HTMLElement>('.shell-pane-main, .shell-pane-workbench, .shell-pane-sidebar');
    const blended = surface && parseCssColorToHex(window.getComputedStyle(surface).backgroundColor, backdropHex);
    const symbolColor = getContrastForeground(blended || backdropHex) === '#111827' ? '#1f1c1e' : '#f2eeee';
    return { color: '#00000000', symbolColor };
  }
  let resolvedFrame = frameHex;
  if (!resolvedFrame) {
    const rawFrameProp =
      canvasStyle.getPropertyValue('--bg-window-frame').trim() ||
      canvasStyle.getPropertyValue('--bg-sidebar').trim() ||
      canvasStyle.getPropertyValue('--bg-island').trim();
    if (rawFrameProp) {
      resolvedFrame = resolveVarColorFromDom(canvasHost, rawFrameProp, backdropHex);
    } else {
      resolvedFrame = resolveVarColorFromDom(canvasHost, 'var(--bg-window-frame)', backdropHex);
    }
  }

  const color = resolvedFrame ?? fallbackFrame;
  const symbolColor = getContrastForeground(color) === '#111827' ? '#1f1c1e' : '#f2eeee';
  return { color, symbolColor };
}
