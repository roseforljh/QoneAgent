/** File mutation evidence carried by the existing tool-result/diff pipeline.
 * Custom tools may publish this contract in details.fileChanges; read-only
 * diff output must not publish mutation evidence.
 */
export type ToolFileChange =
  | { path: string; oldContent: string | null; newContent: string | null }
  | { path: string; patch: string };

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

const toolFileChangesCache = new WeakMap<object, ToolFileChange[]>();

export function toolFileChanges(result: unknown): ToolFileChange[] {
  if (typeof result === "string") {
    try { result = JSON.parse(result); } catch { return []; }
  }
  if (!result || typeof result !== "object") return [];
  const cached = toolFileChangesCache.get(result);
  if (cached) return cached;
  const changes = record(record(result)?.details)?.fileChanges;
  if (!Array.isArray(changes)) {
    toolFileChangesCache.set(result, []);
    return [];
  }
  const parsed = changes.flatMap((value): ToolFileChange[] => {
    const change = record(value);
    if (!change || typeof change.path !== "string" || !change.path.trim()) return [];
    if ((typeof change.oldContent === "string" || change.oldContent === null) &&
        (typeof change.newContent === "string" || change.newContent === null)) {
      return [{ path: change.path, oldContent: change.oldContent, newContent: change.newContent }];
    }
    return typeof change.patch === "string" && change.patch.trim() ? [{ path: change.path, patch: change.patch }] : [];
  });
  toolFileChangesCache.set(result, parsed);
  return parsed;
}

const DEFAULT_MAX_PERSISTED_TEXT = 32_768;

function truncatePersistedText(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const omitted = text.length - limit;
  const marker = `\n...[truncated ${omitted} chars]...\n`;
  if (limit <= marker.length + 16) return text.slice(0, limit);
  const budget = limit - marker.length;
  const head = Math.ceil(budget * 0.65);
  const tail = budget - head;
  return `${text.slice(0, head)}${marker}${text.slice(text.length - tail)}`;
}

// 写时复制遍历：仅在子树存在超长文本时分配新容器，并同步检测循环引用与不可序列化 BigInt。
function boundPersistedValue(value: unknown, limit: number, seen: Set<object>, preserveKey = false): unknown {
  if (typeof value === "string") return preserveKey || value.length <= limit ? value : truncatePersistedText(value, limit);
  if (typeof value === "bigint") throw new TypeError("Do not know how to serialize a BigInt");
  if (!value || typeof value !== "object") return value;
  if (seen.has(value)) throw new TypeError("Converting circular structure to JSON");
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      let copy: unknown[] | undefined;
      for (let i = 0; i < value.length; i++) {
        const item = value[i];
        const next = boundPersistedValue(item, limit, seen, preserveKey);
        if (next !== item) {
          if (!copy) copy = value.slice();
          copy[i] = next;
        }
      }
      return copy ?? value;
    }
    const obj = value as Record<string, unknown>;
    let copy: Record<string, unknown> | undefined;
    for (const key in obj) {
      if (!Object.hasOwn(obj, key)) continue;
      const entry = obj[key];
      // 保留 fileChanges 完整 diff，仅截断其余超大工具文本输出；不影响模型上下文 raw_message。
      const next = boundPersistedValue(entry, limit, seen, preserveKey || key === "fileChanges");
      if (next !== entry) {
        if (!copy) copy = { ...obj };
        copy[key] = next;
      }
    }
    return copy ?? value;
  } finally {
    seen.delete(value);
  }
}

/** Preserve structured fields (e.g. fileChanges) while bounding oversized tool text; idempotent. */
export function persistedToolResult(value: unknown, maxTextChars = DEFAULT_MAX_PERSISTED_TEXT): unknown {
  if (value === undefined || typeof value === "function" || typeof value === "symbol") return "";
  if (typeof value === "string") return value.length <= maxTextChars ? value : truncatePersistedText(value, maxTextChars);
  if (value === null || typeof value === "number" || typeof value === "boolean") return value;
  try {
    return boundPersistedValue(value, maxTextChars, new Set());
  } catch { return truncatePersistedText(String(value), maxTextChars); }
}
