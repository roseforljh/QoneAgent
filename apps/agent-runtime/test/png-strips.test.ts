import { expect, test } from "bun:test";
import { deflateSync, crc32 } from "node:zlib";
import { decodePng, encodePng } from "../src/png-strips";

/** Builds an RGBA PNG whose rows use the given filters, as an encoder would write them. */
function rgbaPng(width: number, pixels: number[][], filters: number[]): Buffer {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * pixels.length);
  pixels.forEach((row, y) => {
    raw[y * (stride + 1)] = filters[y]!;
    for (let i = 0; i < stride; i++) {
      const left = i >= 4 ? row[i - 4]! : 0, up = y ? pixels[y - 1]![i]! : 0, corner = y && i >= 4 ? pixels[y - 1]![i - 4]! : 0;
      const p = left + up - corner;
      const nearest = [left, up, corner].reduce((best, value) => Math.abs(p - value) < Math.abs(p - best) ? value : best);
      raw[y * (stride + 1) + 1 + i] = row[i]! - [0, left, up, (left + up) >> 1, nearest][filters[y]!]!;
    }
  });
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const size = Buffer.alloc(4), check = Buffer.alloc(4);
    size.writeUInt32BE(data.length); check.writeUInt32BE(crc32(body));
    return Buffer.concat([size, body, check]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0); header.writeUInt32BE(pixels.length, 4); header[8] = 8; header[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

test("screenshot strips survive every PNG row filter and join top to bottom", () => {
  const rows = Array.from({ length: 5 }, (_, y) => Array.from({ length: 12 }, (_, i) => i % 4 === 3 ? 255 : (y * 71 + i * 37) % 256));
  const rgb = Buffer.from(rows.flatMap((row) => row.filter((_, i) => i % 4 !== 3)));
  const decoded = decodePng(rgbaPng(3, rows, [0, 1, 2, 3, 4]));
  expect(decoded).toEqual({ width: 3, height: 5, rgb });
  const joined = decodePng(encodePng(3, [decoded.rgb, decoded.rgb.subarray(0, 18)]));
  expect(joined).toEqual({ width: 3, height: 7, rgb: Buffer.concat([rgb, rgb.subarray(0, 18)]) });
  expect(() => decodePng(Buffer.from("not a png at all"))).toThrow("Not a PNG");
});
