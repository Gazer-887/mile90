import { crc32, deflateSync, inflateSync } from 'node:zlib';

export type PixelRect = { x: number; y: number; width: number; height: number };
export type Rect = PixelRect | { x: number; y: number; w: number; h: number };

export function bounds(rect: Rect): PixelRect {
  return 'width' in rect ? rect : { x: rect.x, y: rect.y, width: rect.w, height: rect.h };
}

export function mapWindowRectsToImageRects(rects: Rect[], windowBounds: Rect, imageWidth: number, imageHeight: number): PixelRect[] {
  const win = bounds(windowBounds);
  const sx = imageWidth / win.width;
  const sy = imageHeight / win.height;
  if (!(sx > 0 && sy > 0 && Number.isFinite(sx + sy))) return [];
  return rects.flatMap(rect => {
    const b = bounds(rect);
    const x = Math.max(0, Math.floor((b.x - win.x) * sx));
    const y = Math.max(0, Math.floor((b.y - win.y) * sy));
    const width = Math.min(imageWidth, Math.ceil((b.x - win.x + b.width) * sx)) - x;
    const height = Math.min(imageHeight, Math.ceil((b.y - win.y + b.height) * sy)) - y;
    return b.width > 0 && b.height > 0 && width > 0 && height > 0 ? [{ x, y, width, height }] : [];
  });
}

const signature = Buffer.from('89504e470d0a1a0a', 'hex');

function chunk(type: string, data: Buffer) {
  const out = Buffer.alloc(data.length + 12);
  out.writeUInt32BE(data.length);
  out.write(type, 4);
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, -4)), out.length - 4);
  return out;
}

function paeth(a: number, b: number, c: number) {
  const da = Math.abs(b - c);
  const db = Math.abs(a - c);
  const dc = Math.abs(a + b - 2 * c);
  return da <= db && da <= dc ? a : db <= dc ? b : c;
}

export function redactPngRects(png: Buffer, rects: Rect[]): Buffer | null {
  try {
    if (!png.subarray(0, 8).equals(signature)) return null;
    const parts: Buffer[] = [];
    let header: Buffer | undefined;
    let ended = false;
    let dataEnded = false;
    let seenPalette = false;
    for (let pos = 8; pos < png.length;) {
      const size = png.readUInt32BE(pos);
      const type = png.toString('latin1', pos + 4, pos + 8);
      const end = pos + 8 + size;
      if (ended || end + 4 > png.length || crc32(png.subarray(pos + 4, end)) !== png.readUInt32BE(end)) return null;
      const data = png.subarray(pos + 8, end);
      if (!header) {
        if (type !== 'IHDR' || size !== 13) return null;
        header = data;
      } else if (type === 'IDAT') {
        if (dataEnded) return null;
        parts.push(data);
      } else if (type === 'IEND') {
        if (size) return null;
        ended = true;
      } else if (type === 'PLTE') {
        if (seenPalette || parts.length > 0) return null;
        seenPalette = true;
      } else {
        if (type === 'tRNS' || !/^[a-z][a-zA-Z][A-Z][a-zA-Z]$/.test(type)) return null;
        dataEnded = parts.length > 0;
      }
      pos = end + 4;
    }
    if (!ended || !parts.length || !header || header[8] !== 8 || header[10] || header[11] || header[12]) return null;
    const width = header.readUInt32BE();
    const height = header.readUInt32BE(4);
    const channels = header[9] === 6 ? 4 : header[9] === 2 ? 3 : 0;
    const stride = width * channels + 1;
    const length = stride * height;
    if (!width || !height || !channels || length > 128 * 1024 * 1024) return null;
    const raw = inflateSync(Buffer.concat(parts), { maxOutputLength: length });
    if (raw.length !== length) return null;
    for (let row = 0; row < length; row += stride) {
      const filter = raw[row];
      if (filter > 4) return null;
      raw[row] = 0;
      if (!filter) continue;
      for (let i = row + 1; i < row + stride; i++) {
        const left = i > row + channels;
        const a = left ? raw[i - channels] : 0;
        const b = row ? raw[i - stride] : 0;
        const c = row && left ? raw[i - stride - channels] : 0;
        raw[i] += filter === 1 ? a : filter === 2 ? b : filter === 3 ? (a + b) >> 1 : paeth(a, b, c);
      }
    }
    if (!rects.length) return png;
    const areas = mapWindowRectsToImageRects(rects, { x: 0, y: 0, width, height }, width, height);
    if (areas.length !== rects.length) return null;
    for (const area of areas) {
      for (let y = area.y; y < area.y + area.height; y++) {
        const start = y * stride + area.x * channels + 1;
        raw.fill(channels === 4 ? Buffer.from([0, 0, 0, 255]) : 0, start, start + area.width * channels);
      }
    }
    return Buffer.concat([signature, chunk('IHDR', header), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
  } catch {
    return null;
  }
}
