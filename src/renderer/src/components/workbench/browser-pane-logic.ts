import type { BrowserSettings } from '../../../../shared/desktop.js';

/**
 * 浏览器面板的纯逻辑。
 *
 * 为什么单独抽出来：面板里有两段逻辑必须能被单测覆盖，而它们不依赖 DOM 事件，
 * 只依赖输入与元素可见性判定结果：
 * 1. 地址栏输入的归一化（补协议、拒绝危险协议）；
 * 2. 原生视图的显隐决策（页签不可见、占位区无尺寸、浮层打开 → 必须隐藏）。
 *
 * 原生视图永远盖在渲染层之上，这两段一旦判错就会出现「控件点不到」或
 * 「网页盖住对话框」，属于用户看得见的事故，因此必须可测。
 */

/** 地址栏输入 → 可交给主进程的 URL；无法识别为网址时返回 null。 */
export function normalizeAddressInput(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const local = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?([/?#]|$)/i.test(trimmed);
  const publicHost = /^[\w-]+(?:\.[\w-]+)+(?::\d+)?(?:[/?#]|$)/i.test(trimmed);
  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed
    : local ? 'http://' + trimmed
    : publicHost && !/\s/.test(trimmed) ? 'https://' + trimmed : null;
  if (!candidate) return null;
  try {
    const url = new URL(candidate);
    return url.username || url.password ? null : candidate;
  } catch {
    return null;
  }
}

export function normalizeBrowserStartShortcut(raw: string): string | null {
  const address = normalizeAddressInput(raw);
  return address === null ? null : new URL(address).href;
}

export function recentLocalServices(urls: readonly string[]): Array<{ port: number; url: string }> {
  const services = new Map<number, string>();
  for (const raw of urls) {
    const address = normalizeBrowserStartShortcut(raw);
    if (!address) continue;
    const { hostname, port, origin } = new URL(address);
    if (port && ['localhost', '127.0.0.1', '[::1]'].includes(hostname) && !services.has(Number(port))) {
      services.set(Number(port), origin);
    }
  }
  return Array.from(services, ([port, url]) => ({ port, url }));
}

const SEARCH_URLS = {
  bing: 'https://www.bing.com/search?q=%s',
  google: 'https://www.google.com/search?q=%s',
  baidu: 'https://www.baidu.com/s?wd=%s',
  duckduckgo: 'https://duckduckgo.com/?q=%s',
} as const;

export function resolveOmniboxInput(raw: string, settings?: Pick<BrowserSettings, 'searchEngine' | 'customSearchUrl'>): string | null {
  const input = raw.trim();
  const url = normalizeAddressInput(input);
  if (url) return url;
  if (!input || /^[a-z][a-z\d+.-]*:(?:\/\/|[^\s])/i.test(input)) return null;
  const engine = settings?.searchEngine ?? 'bing';
  const template = engine === 'custom' ? settings?.customSearchUrl : SEARCH_URLS[engine];
  if (!template) return null;
  const query = encodeURIComponent(input);
  const suffix = template.includes('?') ? '&q=' : '?q=';
  const searchUrl = template.includes('%s') || template.includes('{query}')
    ? template.replaceAll('%s', query).replaceAll('{query}', query)
    : template + suffix + query;
  return /^https?:\/\//i.test(searchUrl) ? normalizeAddressInput(searchUrl) : null;
}

export interface NativeViewVisibilityInput {
  /** 占位元素是否仍在文档里。 */
  connected: boolean;
  /** 占位元素按 CSS 可见性判定是否可见（display/visibility/content-visibility）。 */
  cssVisible: boolean;
  width: number;
  height: number;
  /** 是否有浮层（对话框、下拉、popover）打开。 */
  overlayOpen: boolean;
  /** 该页签是否当前激活。 */
  active: boolean;
}

/**
 * 原生视图是否应该可见。
 *
 * 只有「全部满足」才显示：元素在文档里、CSS 可见、有实际尺寸、没有浮层、页签激活。
 * 任一不满足都隐藏——隐藏的代价只是网页暂时看不见，显示的代价是用户点不到控件。
 */
export function shouldShowNativeView(input: NativeViewVisibilityInput): boolean {
  if (!input.connected) return false;
  if (!input.cssVisible) return false;
  if (input.overlayOpen) return false;
  if (!input.active) return false;
  return input.width > 4 && input.height > 4;
}

/** 批注归一化坐标 → 截图像素矩形（用于主进程裁剪）。 */
export function annotationToCropRect(
  crop: { x: number; y: number; width: number; height: number },
  imageWidth: number,
  imageHeight: number,
): { x: number; y: number; width: number; height: number } {
  const x = Math.round(crop.x * imageWidth);
  const y = Math.round(crop.y * imageHeight);
  const width = Math.round(crop.width * imageWidth);
  const height = Math.round(crop.height * imageHeight);
  return {
    x: Math.max(0, Math.min(imageWidth - 1, x)),
    y: Math.max(0, Math.min(imageHeight - 1, y)),
    width: Math.max(1, Math.min(imageWidth - x, width)),
    height: Math.max(1, Math.min(imageHeight - y, height)),
  };
}

/** 发送前核对卡的文案：截图、批注、页面标题、网址逐项写清。 */
export function buildCaptureReviewText(input: {
  title: string;
  url: string;
  name: string;
  width: number;
  height: number;
  sizeBytes: number;
  annotations: readonly { type: string; text?: string }[];
}): string {
  const lines: string[] = [
    '[浏览器截图]',
    `页面标题：${input.title.trim() || '（无标题）'}`,
    `网址：${input.url.trim() || '（空白页）'}`,
    `截图：${input.name}（${input.width}×${input.height}，${Math.round(input.sizeBytes / 1024)} KB）`,
  ];
  if (input.annotations.length === 0) {
    lines.push('批注：（无）');
    return lines.join('\n');
  }
  lines.push('批注：');
  input.annotations.forEach((item, index) => {
    const order = index + 1;
    if (item.type === 'text') {
      lines.push(`  ${order}. 文字批注「${(item.text ?? '').trim() || '（空）'}」`);
    } else if (item.type === 'arrow') {
      lines.push(`  ${order}. 箭头指向`);
    } else {
      lines.push(`  ${order}. 框选区域`);
    }
  });
  return lines.join('\n');
}
