import { crc32, deflateSync, inflateSync } from 'node:zlib';
import { expect, it } from 'vitest';
import { mapWindowRectsToImageRects, redactPngRects } from '../../src/main/png-redact.js';

function chunk(type: string, data: Buffer) {
  const part = Buffer.concat([Buffer.alloc(4), Buffer.from(type), data, Buffer.alloc(4)]);
  part.writeUInt32BE(data.length);
  part.writeUInt32BE(crc32(part.subarray(4, -4)), part.length - 4);
  return part;
}

function png(channels = 4, filter = 0, depth = 8, interlace = 0, type = channels === 4 ? 6 : 2) {
  const header = Buffer.from([0,0,0,3,0,0,0,2,depth,type,0,0,interlace]);
  // 上行全 20，下行全 40。分别编码首像素和后续像素的预测残差。
  const raw = Buffer.concat([Buffer.from([0]), Buffer.alloc(3 * channels, 20), Buffer.from([filter]),
    Buffer.alloc(channels, [40,40,20,30,20][filter]), Buffer.alloc(2 * channels, [40,0,20,10,0][filter])]);
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

const rect = { x: 1, y: 1, w: 1, h: 1 };

it.each([0,1,2,3,4])('解滤 %i，并只覆盖指定像素', filter => {
  for (const channels of [3, 4]) {
    const out = redactPngRects(png(channels, filter), [rect])!;
    const data = inflateSync(out.subarray(41, 41 + out.readUInt32BE(33)));
    expect(data).toEqual(Buffer.concat([Buffer.from([0]), Buffer.alloc(3 * channels, 20), Buffer.from([0]),
      Buffer.alloc(channels, 40), Buffer.from(channels === 4 ? [0,0,0,255] : [0,0,0]), Buffer.alloc(channels, 40)]));
    expect(redactPngRects(out, [rect])).toEqual(out);
  }
});

it('映射负坐标、缩放、向外取整并裁剪', () => {
  expect(mapWindowRectsToImageRects([{ x: -11, y: 2, w: 6, h: 30 }],
    { x: -10, y: 1, width: 10, height: 10 }, 5, 20)).toEqual([{ x: 0, y: 2, width: 3, height: 18 }]);
});

it('空区域保留有效原缓冲，损坏或不支持时一律拒绝输出', () => {
  const input = png();
  expect(redactPngRects(input, [])).toBe(input);
  const damaged = Buffer.from(input);
  damaged[42] ^= 1;
  expect(redactPngRects(damaged, [])).toBeNull();
  for (const bad of [damaged, input.subarray(1), input.subarray(0, -1), png(4, 5), png(4, 0, 16),
    png(4, 0, 8, 1), png(4, 0, 8, 0, 3)]) expect(redactPngRects(bad, [rect])).toBeNull();
});

it('拒绝重复或错序 PLTE，以及会改变透明度的 tRNS', () => {
  const input = png(3);
  const ihdrEnd = 33;
  const iendStart = input.length - 12;
  const duplicatePlte = Buffer.concat([
    input.subarray(0, ihdrEnd), chunk('PLTE', Buffer.alloc(3)), chunk('PLTE', Buffer.alloc(3)), input.subarray(ihdrEnd),
  ]);
  const latePlte = Buffer.concat([
    input.subarray(0, iendStart), chunk('PLTE', Buffer.alloc(3)), input.subarray(iendStart),
  ]);
  const transparent = Buffer.concat([
    input.subarray(0, ihdrEnd), chunk('tRNS', Buffer.alloc(6)), input.subarray(ihdrEnd),
  ]);
  for (const bad of [duplicatePlte, latePlte, transparent]) expect(redactPngRects(bad, [rect])).toBeNull();
});
