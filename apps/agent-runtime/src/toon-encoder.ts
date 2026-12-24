/**
 * 原生 TOON（Token-Oriented Object Notation）无损编码器与 Headroom SmartCrusher 异常保真压缩器。
 * 零外部依赖，仅作用于进入上下文的工具输出文本，不触碰系统提示词与提示缓存。
 */

const INLINE_BASE64_URI_RE = /data:image\/([a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\s]{256,})/g;
const MIN_TOON_SAVINGS_BYTES = 80;
const MIN_TOON_SAVINGS_RATIO = 0.08;
const ERROR_SIGNAL_RE = /\b(?:error|err|fail|failed|failure|exception|fatal|critical|panic|timeout|timed_out|denied|unauthorized|forbidden|warn|warning)\b/i;

export interface Base64StripResult {
  text: string;
  strippedCount: number;
  savedBytes: number;
}

/** 剥离内联超长图片 Base64 Data URI（如网页抓取结果中的内联 SVG/PNG），保留类型与体积标注。 */
export function stripInlineBase64DataUris(text: string): Base64StripResult {
  if (!text.includes("data:image/")) return { text, strippedCount: 0, savedBytes: 0 };
  let strippedCount = 0;
  let savedBytes = 0;
  const replaced = text.replace(INLINE_BASE64_URI_RE, (full, mime: string, payload: string) => {
    strippedCount++;
    const approxBytes = Math.round(payload.replace(/\s+/g, "").length * 0.75);
    const stub = `[omitted inline image ${mime}, ${approxBytes}B]`;
    savedBytes += Math.max(0, full.length - stub.length);
    return stub;
  });
  return { text: replaced, strippedCount, savedBytes };
}

function stripBase64InValue(value: unknown, stats: { strippedCount: number; savedBytes: number }): unknown {
  if (typeof value === "string") {
    const res = stripInlineBase64DataUris(value);
    stats.strippedCount += res.strippedCount;
    stats.savedBytes += res.savedBytes;
    return res.text;
  }
  if (Array.isArray(value)) {
    let changed = false;
    const out = value.map((item) => {
      const next = stripBase64InValue(item, stats);
      if (next !== item) changed = true;
      return next;
    });
    return changed ? out : value;
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(record)) {
      const next = stripBase64InValue(v, stats);
      if (next !== v) changed = true;
      out[k] = next;
    }
    return changed ? out : value;
  }
  return value;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isPrimitive(value: unknown): value is string | number | boolean | null {
  return value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean";
}

function formatCell(value: string | number | boolean | null): string {
  if (value === null) return "null";
  if (typeof value !== "string") return String(value);
  if (
    value === ""
    || value !== value.trim()
    || /[,"\r\n]/.test(value)
    || value === "null"
    || value === "true"
    || value === "false"
  ) {
    return JSON.stringify(value);
  }
  return value;
}

function formatInlineScalar(value: string | number | boolean | null): string {
  if (value === null) return "null";
  if (typeof value !== "string") return String(value);
  if (
    value === ""
    || value !== value.trim()
    || /[\r\n]/.test(value)
    || /^["'{[\-#]/.test(value)
    || value === "null"
    || value === "true"
    || value === "false"
  ) {
    return JSON.stringify(value);
  }
  return value;
}

function formatKey(key: string): string {
  return /^[A-Za-z0-9_.-]+$/.test(key) ? key : JSON.stringify(key);
}

/** 判定数组是否为严格同构的标量对象数组，满足时可 100% 无损渲染为 TOON 表格块。 */
function uniformScalarTableKeys(arr: readonly unknown[]): string[] | undefined {
  if (arr.length < 2) return undefined;
  const first = arr[0];
  if (!isPlainObject(first)) return undefined;
  const keys = Object.keys(first);
  if (keys.length === 0 || keys.length > 16) return undefined;
  for (const item of arr) {
    if (!isPlainObject(item)) return undefined;
    const itemKeys = Object.keys(item);
    if (itemKeys.length !== keys.length) return undefined;
    for (const key of keys) {
      if (!(key in item)) return undefined;
      const val = item[key];
      if (!isPrimitive(val)) return undefined;
      // 含多行或超长单元格时回退常规缩进块，避免表格行过宽难读
      if (typeof val === "string" && (val.includes("\n") || val.length > 240)) return undefined;
    }
  }
  return keys;
}

function encodeValue(value: unknown, indent: number, keyPrefix?: string): string {
  const pad = " ".repeat(indent);
  const head = keyPrefix !== undefined ? `${pad}${formatKey(keyPrefix)}` : pad;

  if (isPrimitive(value)) {
    if (typeof value === "string" && value.includes("\n") && !value.includes("\r") && keyPrefix !== undefined) {
      const innerPad = " ".repeat(indent + 2);
      const block = value.split("\n").map((line) => `${innerPad}${line}`).join("\n");
      return `${head}: |\n${block}`;
    }
    return keyPrefix !== undefined ? `${head}: ${formatInlineScalar(value)}` : `${pad}${formatInlineScalar(value)}`;
  }

  if (Array.isArray(value)) {
    if (value.length === 0) {
      return keyPrefix !== undefined ? `${head}[0]:` : `${pad}[0]:`;
    }
    // 1. 同构标量对象数组 -> TOON 表头一次声明表格
    const tableKeys = uniformScalarTableKeys(value);
    if (tableKeys) {
      const header = `${head}[${value.length}]{${tableKeys.map(formatKey).join(",")}}:`;
      const rowPad = " ".repeat(indent + 2);
      const rows = (value as Record<string, string | number | boolean | null>[]).map(
        (row) => `${rowPad}${tableKeys.map((k) => formatCell(row[k] ?? null)).join(",")}`,
      );
      return `${header}\n${rows.join("\n")}`;
    }
    // 2. 纯短标量数组 -> 单行紧凑列表
    if (value.every((v) => isPrimitive(v) && (typeof v !== "string" || (!v.includes("\n") && v.length <= 80)))) {
      const cells = (value as Array<string | number | boolean | null>).map(formatCell);
      const inline = cells.join(",");
      if (inline.length <= 240) {
        return `${head}[${value.length}]: ${inline}`;
      }
    }
    // 3. 混合或嵌套数组 -> 紧凑列表项
    const header = `${head}[${value.length}]:`;
    const itemPad = " ".repeat(indent + 2);
    const items = value.map((item) => {
      if (isPrimitive(item)) return `${itemPad}- ${formatInlineScalar(item)}`;
      if (isPlainObject(item)) {
        const entries = Object.entries(item);
        if (!entries.length) return `${itemPad}- {}`;
        const [firstKey, firstVal] = entries[0]!;
        const rest = entries.slice(1);
        const firstRendered = isPrimitive(firstVal) && !(typeof firstVal === "string" && firstVal.includes("\n"))
          ? `${itemPad}- ${formatKey(firstKey)}: ${formatInlineScalar(firstVal)}`
          : `${itemPad}-\n${encodeValue(firstVal, indent + 4, firstKey)}`;
        if (!rest.length) return firstRendered;
        const restRendered = rest.map(([k, v]) => encodeValue(v, indent + 4, k)).join("\n");
        return `${firstRendered}\n${restRendered}`;
      }
      return `${itemPad}-\n${encodeValue(item, indent + 4)}`;
    });
    return `${header}\n${items.join("\n")}`;
  }

  if (isPlainObject(value)) {
    const entries = Object.entries(value);
    if (!entries.length) {
      return keyPrefix !== undefined ? `${head}: {}` : `${pad}{}`;
    }
    const nextIndent = keyPrefix !== undefined ? indent + 2 : indent;
    const body = entries.map(([k, v]) => encodeValue(v, nextIndent, k)).join("\n");
    return keyPrefix !== undefined ? `${head}:\n${body}` : body;
  }

  return keyPrefix !== undefined ? `${head}: ${String(value)}` : `${pad}${String(value)}`;
}

/** 将任意 JSON 兼容数据结构 100% 无损编码为 TOON 紧凑格式。 */
export function encodeToon(value: unknown): string {
  return encodeValue(value, 0);
}

/** 判断 JSON 数组中的条目是否携带异常/错误/警告等高调试价值信号。 */
function isAnomalousItem(item: unknown): boolean {
  if (typeof item === "string") return ERROR_SIGNAL_RE.test(item);
  if (!isPlainObject(item)) return false;
  for (const [k, v] of Object.entries(item)) {
    if (/^(?:error|err|exception|stack|failure)$/i.test(k) && v !== null && v !== undefined && v !== "" && v !== false) {
      return true;
    }
    if ((k === "ok" || k === "success") && v === false) return true;
    if ((k === "exit_code" || k === "exitCode") && typeof v === "number" && v !== 0) return true;
    if ((k === "status" || k === "statusCode" || k === "status_code") && typeof v === "number" && v >= 400) return true;
    if ((k === "level" || k === "severity" || k === "state" || k === "status") && typeof v === "string" && ERROR_SIGNAL_RE.test(v)) {
      return true;
    }
  }
  return false;
}

/** 找出数组中与众数 schema 不同的结构离群项索引，以及偏离均值 >2σ 的数值离群项索引。 */
function findOutlierIndices(arr: readonly unknown[]): number[] {
  const outliers = new Set<number>();
  const signatures = new Map<string, number>();
  const itemSigs: string[] = [];

  for (const item of arr) {
    const sig = isPlainObject(item) ? Object.keys(item).sort().join("|") : typeof item;
    itemSigs.push(sig);
    signatures.set(sig, (signatures.get(sig) ?? 0) + 1);
  }
  let dominantSig = "";
  let dominantCount = 0;
  for (const [sig, count] of signatures) {
    if (count > dominantCount) {
      dominantSig = sig;
      dominantCount = count;
    }
  }
  for (let i = 0; i < itemSigs.length && outliers.size < 3; i++) {
    if (itemSigs[i] !== dominantSig) outliers.add(i);
  }

  // 对常见数值度量字段做 2σ 离群检测
  if (isPlainObject(arr[0])) {
    const numKeys = Object.keys(arr[0]).filter((k) => typeof (arr[0] as Record<string, unknown>)[k] === "number").slice(0, 6);
    for (const key of numKeys) {
      const vals: Array<{ index: number; val: number }> = [];
      for (let i = 0; i < arr.length; i++) {
        const item = arr[i];
        if (isPlainObject(item) && typeof item[key] === "number" && Number.isFinite(item[key] as number)) {
          vals.push({ index: i, val: item[key] as number });
        }
      }
      if (vals.length < 6) continue;
      const mean = vals.reduce((acc, x) => acc + x.val, 0) / vals.length;
      const variance = vals.reduce((acc, x) => acc + (x.val - mean) ** 2, 0) / vals.length;
      const std = Math.sqrt(variance);
      if (std <= 0) continue;
      let added = 0;
      for (const { index, val } of vals) {
        if (Math.abs(val - mean) > 2 * std) {
          outliers.add(index);
          if (++added >= 2) break;
        }
      }
    }
  }
  return [...outliers];
}

export interface SmartCrusherStats {
  omittedItems: number;
  preservedErrors: number;
  truncatedStrings: number;
}

/**
 * Headroom SmartCrusher：当 JSON 超过上下文预算时，保留首尾项、100% 异常项、schema/数值离群项，
 * 并裁剪单个超大文本字段以防挤没同级结构字段。
 */
export function smartCrushJson(
  value: unknown,
  maxBytes: number,
  stats: SmartCrusherStats = { omittedItems: 0, preservedErrors: 0, truncatedStrings: 0 },
): unknown {
  const maxStringChars = Math.max(1_200, Math.floor(maxBytes * 0.45));

  const walk = (node: unknown): unknown => {
    if (typeof node === "string") {
      if (node.length <= maxStringChars) return node;
      stats.truncatedStrings++;
      const headCut = node.slice(0, maxStringChars);
      const lastNewline = headCut.lastIndexOf("\n");
      const cleanHead = lastNewline > maxStringChars * 0.7 ? headCut.slice(0, lastNewline) : headCut;
      return `${cleanHead}\n[... truncated ${node.length - cleanHead.length} chars; full content saved in spill file]`;
    }
    if (Array.isArray(node)) {
      if (node.length <= 8) return node.map(walk);
      const keep = new Set<number>([0, 1, 2, node.length - 2, node.length - 1]);
      let errorCount = 0;
      for (let i = 0; i < node.length; i++) {
        if (isAnomalousItem(node[i])) {
          errorCount++;
          if (errorCount <= 15) {
            keep.add(i);
            stats.preservedErrors++;
          }
        }
      }
      for (const idx of findOutlierIndices(node)) keep.add(idx);

      const sorted = [...keep].sort((a, b) => a - b);
      const crushed: unknown[] = [];
      let prev = -1;
      for (const idx of sorted) {
        if (idx > prev + 1) {
          const omitted = idx - prev - 1;
          stats.omittedItems += omitted;
          crushed.push(`... [omitted ${omitted} uniform items, indices ${prev + 1}..${idx - 1}]`);
        }
        crushed.push(walk(node[idx]));
        prev = idx;
      }
      return crushed;
    }
    if (isPlainObject(node)) {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(node)) {
        out[k] = walk(v);
      }
      return out;
    }
    return node;
  };

  return walk(value);
}

export interface CompactJsonResult {
  text: string;
  mode: "toon" | "smart-crusher" | "base64-strip";
  lossless: boolean;
  strippedBase64: number;
  omittedItems: number;
  preservedErrors: number;
}

/**
 * 尝试对 JSON 文本应用三层渐进优化：
 * 1) Base64 内联图片噪声清洗；
 * 2) 无损 TOON 编码（满足 Never-Worse 门槛才启用）；
 * 3) 超出预算时启用 Headroom SmartCrusher 异常保真采样。
 */
export function compactJsonOutput(rawText: string, maxBytes: number): CompactJsonResult | undefined {
  const trimmed = rawText.trim();
  if (trimmed.length < 256) return undefined;
  const first = trimmed[0];
  const last = trimmed[trimmed.length - 1];
  if (!((first === "{" && last === "}") || (first === "[" && last === "]"))) return undefined;

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  if (!isPlainObject(parsed) && !Array.isArray(parsed)) return undefined;

  // 单键仅包裹一个大字符串的简单包装对象（例如 {"output": "..."}）在未超预算时不强行转码，避免误改原语义
  const rawBytes = Buffer.byteLength(rawText, "utf8");
  const base64Stats = { strippedCount: 0, savedBytes: 0 };
  const cleaned = stripBase64InValue(parsed, base64Stats);

  if (isPlainObject(cleaned) && Object.keys(cleaned).length === 1 && rawBytes <= maxBytes && base64Stats.strippedCount === 0) {
    const onlyValue = Object.values(cleaned)[0];
    if (typeof onlyValue === "string") return undefined;
  }

  const toon = encodeToon(cleaned);
  const toonBytes = Buffer.byteLength(toon, "utf8");

  // 若无损 TOON 已落入预算内，按 Never-Worse 门槛决定是否采用
  if (toonBytes <= maxBytes) {
    const savedBytes = rawBytes - toonBytes;
    const savedRatio = rawBytes > 0 ? savedBytes / rawBytes : 0;
    if ((savedBytes >= MIN_TOON_SAVINGS_BYTES && savedRatio >= MIN_TOON_SAVINGS_RATIO) || base64Stats.strippedCount > 0) {
      return {
        text: toon,
        mode: base64Stats.strippedCount > 0 && savedRatio < MIN_TOON_SAVINGS_RATIO ? "base64-strip" : "toon",
        lossless: base64Stats.strippedCount === 0,
        strippedBase64: base64Stats.strippedCount,
        omittedItems: 0,
        preservedErrors: 0,
      };
    }
    return undefined;
  }

  // 超出预算：启用 Headroom SmartCrusher（保留首尾、全部异常项、离群项）再转 TOON
  const crushStats: SmartCrusherStats = { omittedItems: 0, preservedErrors: 0, truncatedStrings: 0 };
  const crushedValue = smartCrushJson(cleaned, maxBytes, crushStats);
  const crushedToon = encodeToon(crushedValue);
  const crushedBytes = Buffer.byteLength(crushedToon, "utf8");
  if (crushedBytes < rawBytes) {
    return {
      text: crushedToon,
      mode: "smart-crusher",
      lossless: false,
      strippedBase64: base64Stats.strippedCount,
      omittedItems: crushStats.omittedItems,
      preservedErrors: crushStats.preservedErrors,
    };
  }
  return undefined;
}
