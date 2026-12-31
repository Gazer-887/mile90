import { t } from '@shared/i18n/index.js';
export interface TickRect {
  top: number;
  bottom: number;
}

/**
 * 根据指针 Y 坐标从有序刻度矩形列表解析命中的刻度索引（传入 `null` 表示已被轨道可视区裁切的不可见项）。
 * 先判定精确垂直区间命中；若处于可视区上下缘容差内，则吸附到最近可见刻度中心，避免逐行移过时掉帧或误中溢出隐藏项。
 */
export function resolveTickIndexFromPointerY(
  clientY: number,
  rects: readonly (TickRect | null)[],
  edgeTolerancePx = 12,
): number {
  if (rects.length === 0 || !Number.isFinite(clientY)) return -1;

  let firstVisible: TickRect | null = null;
  let lastVisible: TickRect | null = null;
  for (let i = 0; i < rects.length; i += 1) {
    const r = rects[i];
    if (!r) continue;
    if (!firstVisible) firstVisible = r;
    lastVisible = r;
    if (clientY >= r.top && clientY < r.bottom) {
      return i;
    }
  }

  if (!firstVisible || !lastVisible) return -1;
  if (clientY < firstVisible.top - edgeTolerancePx || clientY > lastVisible.bottom + edgeTolerancePx) {
    return -1;
  }

  let bestIndex = -1;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (let i = 0; i < rects.length; i += 1) {
    const r = rects[i];
    if (!r) continue;
    const center = (r.top + r.bottom) / 2;
    const distance = Math.abs(clientY - center);
    if (distance < bestDistance) {
      bestDistance = distance;
      bestIndex = i;
    }
  }
  return bestIndex;
}

export interface RailPreviewPositionInput {
  tickTop: number;
  tickBottom: number;
  railLeft: number;
  cardWidth: number;
  cardHeight: number;
  viewportWidth: number;
  viewportHeight: number;
  gapPx?: number;
  paddingPx?: number;
}

/**
 * 计算单一刻度预览卡片的视口固定定位：置于右侧轨道左侧并垂直居中于当前刻度，上下做视口钳位。
 */
export function computeRailPreviewPosition(
  input: RailPreviewPositionInput,
): { left: number; top: number } {
  const gapPx = input.gapPx ?? 10;
  const paddingPx = input.paddingPx ?? 12;

  const maxLeft = Math.max(paddingPx, input.viewportWidth - 138 - input.cardWidth - paddingPx);
  const rawLeft = input.railLeft - input.cardWidth - gapPx;
  const left = Math.round(Math.min(maxLeft, Math.max(paddingPx, rawLeft)));

  const tickCenterY = (input.tickTop + input.tickBottom) / 2;
  const minTop = 40 + paddingPx;
  const maxTop = Math.max(minTop, input.viewportHeight - input.cardHeight - paddingPx);
  const rawTop = tickCenterY - input.cardHeight / 2;
  const top = Math.round(Math.min(maxTop, Math.max(minTop, rawTop)));

  return { left, top };
}

export interface PreviewTextOptions {
  /** 正文剥离交互代码块后为空时的提示文案。 */
  emptyGenuiFallback?: string;
}

/**
 * 清洗时间线与刻度预览摘要：
 * 移除 `dsh-ui` 围栏（含流式未闭合块）与 `<dsh-ui>` 标签，剥除常见 Markdown 标记，
 * 保留 `snake_case` 标识符下划线并限制长度。
 */
export function formatTimelinePreviewText(
  raw: string,
  maxChars: number,
  opts?: PreviewTextOptions,
): string {
  if (!raw) return '';
  const hadGenuiBlock = /(?:```|~~~)[ \t]*dsh-ui\b|<dsh-ui>/i.test(raw);

  let text = raw
    // 完整或未闭合的 dsh-ui 围栏整块移除
    .replace(/(?:```|~~~)[ \t]*dsh-ui\b[^\r\n]*[\r\n][\s\S]*?(?:```|~~~)/gi, ' ')
    .replace(/(?:```|~~~)[ \t]*dsh-ui\b[\s\S]*$/gi, ' ')
    .replace(/<dsh-ui>[\s\S]*?(?:<\/dsh-ui>|$)/gi, ' ')
    // 清除代码块围栏标记行本身，保留内部说明文字
    .replace(/(?:```|~~~)[a-zA-Z0-9_-]*/g, ' ')
    // 链接与图片只保留人类可读标签
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    // 行内修饰标记剥离（保留 word_word 标识符内的下划线）
    .replace(/`([^`\r\n]+)`/g, '$1')
    .replace(/\*\*([^*\r\n]+)\*\*/g, '$1')
    .replace(/__([^_\r\n]+)__/g, '$1')
    .replace(/~~([^~\r\n]+)~~/g, '$1')
    .replace(/\*([^*\r\n]+)\*/g, '$1')
    .replace(/(^|\s)_([^_\r\n]+)_(\s|$)/g, '$1$2$3');

  text = text
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s{0,3}(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+\.\s+)/, ''))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!text) {
    return hadGenuiBlock ? (opts?.emptyGenuiFallback ?? t('team.interactiveView')) : '';
  }
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

export interface ResolveActiveNavInput {
  navMessageIds: readonly string[];
  itemTops: ReadonlyMap<string, number>;
  containerTop: number;
  containerClientHeight: number;
  scrollTop: number;
  scrollHeight: number;
}

/**
 * 解析当前阅读位置对应的刻度消息 ID：
 * 当已滚至会话底部时直接高亮最后一条（防止末轮过短时永远卡在倒数第二根）。
 */
export function resolveActiveNavMessageId(input: ResolveActiveNavInput): string | null {
  const { navMessageIds, itemTops, containerTop, containerClientHeight, scrollTop, scrollHeight } =
    input;
  if (navMessageIds.length === 0) return null;

  const isScrollable = scrollHeight > containerClientHeight + 8;
  const atBottom = scrollHeight - scrollTop - containerClientHeight <= 8;
  if (isScrollable && atBottom) {
    return navMessageIds[navMessageIds.length - 1] ?? null;
  }

  const threshold = containerTop + containerClientHeight * 0.3;
  let current: string | null = null;
  for (const id of navMessageIds) {
    const top = itemTops.get(id);
    if (top === undefined) continue;
    if (top <= threshold) current = id;
    else break;
  }
  return current ?? navMessageIds[0] ?? null;
}
