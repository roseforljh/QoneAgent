import { crc32, deflateSync, inflateSync } from "node:zlib";

const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

/** Decodes what Chromium's screenshots use (8-bit RGB or RGBA, not interlaced) to plain RGB rows. */
export function decodePng(png: Buffer): { width: number; height: number; rgb: Buffer } {
  if (!png.subarray(0, 8).equals(SIGNATURE)) throw new Error("Not a PNG screenshot");
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  const channels = png[25] === 6 ? 4 : png[25] === 2 ? 3 : 0;
  if (png[24] !== 8 || !channels || png[28] !== 0) throw new Error("Unsupported PNG screenshot format");
  const data: Buffer[] = [];
  for (let at = 8; at < png.length;) {
    const length = png.readUInt32BE(at);
    if (png.toString("latin1", at + 4, at + 8) === "IDAT") data.push(png.subarray(at + 8, at + 8 + length));
    at += length + 12;
  }
  const raw = inflateSync(Buffer.concat(data));
  const stride = width * channels;
  const rgb = Buffer.allocUnsafe(width * height * 3);
  let previous: Buffer = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let i = 0; filter && i < stride; i++) {
      const left = i >= channels ? row[i - channels]! : 0;
      const up = previous[i]!;
      const corner = i >= channels ? previous[i - channels]! : 0;
      let predicted = filter === 1 ? left : filter === 2 ? up : (left + up) >> 1;
      if (filter === 4) {
        const estimate = left + up - corner;
        const a = Math.abs(estimate - left), b = Math.abs(estimate - up), c = Math.abs(estimate - corner);
        predicted = a <= b && a <= c ? left : b <= c ? up : corner;
      }
      row[i] = row[i]! + predicted;
    }
    for (let x = 0, from = 0, to = y * width * 3; x < width; x++, from += channels, to += 3) {
      rgb[to] = row[from]!; rgb[to + 1] = row[from + 1]!; rgb[to + 2] = row[from + 2]!;
    }
    previous = row;
  }
  return { width, height, rgb };
}

function chunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), body.length + 4);
  return out;
}

/** Joins RGB strips of one width from top to bottom into a PNG. */
export function encodePng(width: number, strips: readonly Buffer[]): Buffer {
  const stride = width * 3;
  const height = strips.reduce((sum, strip) => sum + strip.length / stride, 0);
  const raw = Buffer.allocUnsafe(height * (stride + 1));
  let y = 0;
  for (const strip of strips) {
    for (let from = 0; from < strip.length; from += stride, y++) {
      // "Up" filter: neighbouring rows of a page are mostly alike, which compresses far better than raw rows.
      const to = y * (stride + 1);
      raw[to] = y ? 2 : 0;
      strip.copy(raw, to + 1, from, from + stride);
    }
  }
  for (let row = height - 1; row > 0; row--) {
    const at = row * (stride + 1) + 1;
    for (let i = 0; i < stride; i++) raw[at + i] = raw[at + i]! - raw[at + i - stride - 1]!;
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  return Buffer.concat([SIGNATURE, chunk("IHDR", header), chunk("IDAT", deflateSync(raw, { level: 6 })), chunk("IEND", Buffer.alloc(0))]);
}
