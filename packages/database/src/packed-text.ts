import { constants, zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { customType } from "drizzle-orm/sqlite-core";
import { sql, type SQL, type SQLWrapper } from "drizzle-orm";

/** Shorter text stays readable as is; compressing it would save next to nothing. */
export const PACK_MIN_BYTES = 1_024;
const SIZE_DIGITS = 10;
// A tool result often repeats a whole file, before and after an edit. The long
// window lets the second copy cost almost nothing.
const OPTIONS = { params: {
  [constants.ZSTD_c_compressionLevel]: 3,
  [constants.ZSTD_c_enableLongDistanceMatching]: 1,
  [constants.ZSTD_c_windowLog]: 24,
} };

/** Long text becomes a BLOB: its original size as ten digits, then zstd data. */
export function packText(text: string): string | Uint8Array {
  if (text.length < PACK_MIN_BYTES / 3) return text;
  const size = Buffer.byteLength(text);
  if (size < PACK_MIN_BYTES) return text;
  const packed = zstdCompressSync(text, OPTIONS);
  // A lone surrogate has no UTF-8 form. SQLite cannot keep it either, but leave that to SQLite.
  if (packed.length + SIZE_DIGITS >= size) return text;
  return Buffer.concat([Buffer.from(String(size).padStart(SIZE_DIGITS, "0"), "latin1"), packed]);
}

export function unpackText(value: string | Uint8Array): string {
  if (typeof value === "string") return value;
  return zstdDecompressSync(value.subarray(SIZE_DIGITS)).toString("utf8");
}

/** A TEXT column whose long values are stored compressed; callers only ever see the text. */
export const packedText = customType<{ data: string; driverData: string | Uint8Array }>({
  dataType: () => "text",
  toDriver: packText,
  fromDriver: unpackText,
});

/** Bytes of the original text, whether or not it is stored compressed. */
export const textBytes = (column: SQLWrapper): SQL<number> => sql<number>`CASE typeof(${column})
  WHEN 'blob' THEN CAST(CAST(substr(${column}, 1, ${sql.raw(String(SIZE_DIGITS))}) AS TEXT) AS INTEGER) ELSE coalesce(octet_length(${column}), 0) END`;
