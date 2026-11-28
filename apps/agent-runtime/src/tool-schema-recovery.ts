import type { Api } from "@earendil-works/pi-ai";

type RecordValue = Record<string, unknown>;
const record = (value: unknown): RecordValue | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : undefined;
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];

export type WireTool = { name: string; declaration: RecordValue; key: string; path: string; schema: RecordValue };

/** Locate declarations after Pi has converted them to the target protocol, including mid-turn additions. */
export function wireTools(api: Api, payload: unknown): WireTool[] {
  const body = record(payload);
  if (!body) return [];
  const google = api === "google-generative-ai" || api === "google-vertex";
  const found: WireTool[] = [];
  function visit(tools: unknown, path: string, scope = "") {
    list(tools).forEach((entry, index) => {
      const item = record(entry);
      if (!item) return;
      const at = `${path}[${index}]`;
      if (item.type === "namespace" && typeof item.name === "string") visit(item.tools, `${at}.tools`, `${scope}${item.name}.`);
      visit(item.functionDeclarations, `${at}.functionDeclarations`, scope);
      const fn = record(item.function);
      const declaration = fn ?? item;
      const key = api === "anthropic-messages" ? "input_schema" : google
        ? (Object.hasOwn(declaration, "parametersJsonSchema") ? "parametersJsonSchema" : "parameters") : "parameters";
      const schema = record(declaration[key]);
      if (typeof declaration.name === "string" && schema) {
        found.push({ name: `${scope}${declaration.name}`, declaration, key, schema, path: `${at}${fn ? ".function" : ""}.${key}` });
      }
    });
  }
  visit(google ? (record(body.config)?.tools ?? body.tools) : body.tools, "tools");
  for (const key of ["messages", "input"]) list(body[key]).forEach((item, index) => visit(record(item)?.tools, `${key}[${index}].tools`));
  return found;
}

const schemaMaps = new Set(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas", "dependencies"]);
const schemaValues = new Set(["items", "prefixItems", "additionalItems", "additionalProperties", "unevaluatedItems", "unevaluatedProperties",
  "contains", "propertyNames", "allOf", "anyOf", "oneOf", "not", "if", "then", "else", "contentSchema"]);
const core = new Set(["type", "title", "description", "properties", "required", "items", "additionalProperties", "enum", "$ref", "$defs", "definitions"]);

/**
 * 扫描正则表达式是否包含模型网关（OpenAI Rust regex / Google RE2 / Unicode 标量值引擎）必拒的语法：
 * 1. 未转义的 UTF-16 代理码位（\uD800-\uDFFF、\u{D800}-\u{DFFF} 或孤立代理字符）
 * 2. 线性自动机引擎不支持的前瞻/后顾断言（(?=、(?!、(?<=、(?<!）与反向引用（\1-\9、\k<...>）
 * 3. ECMA-262 Unicode 模式语法错误
 * 严格区分反斜杠奇偶与字符类 `[...]` 边界，保留 `^\\uD800$`、`(?:...)`、`^😀$` 等合法正则。
 */
export function isInvalidWireRegexPattern(pattern: string): boolean {
  let inCharClass = false;
  for (let i = 0; i < pattern.length;) {
    const ch = pattern.charCodeAt(i);
    if (ch === 0x5c /* \ */) {
      if (i + 1 >= pattern.length) return true;
      const next = pattern.charCodeAt(i + 1);
      if (next === 0x75 /* u */) {
        if (pattern.charCodeAt(i + 2) === 0x7b /* { */) {
          const braced = /^\{([0-9a-fA-F]+)\}/.exec(pattern.slice(i + 2));
          if (!braced) return true;
          const cp = Number.parseInt(braced[1]!, 16);
          if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return true;
          i += 2 + braced[0].length;
          continue;
        }
        const hex = pattern.slice(i + 2, i + 6);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          const cp = Number.parseInt(hex, 16);
          if (cp >= 0xd800 && cp <= 0xdfff) return true;
          i += 6;
          continue;
        }
      }
      if (!inCharClass && ((next >= 0x31 && next <= 0x39) || next === 0x6b /* k */)) return true;
      i += 2;
      continue;
    }
    if (!inCharClass && ch === 0x5b /* [ */) {
      inCharClass = true;
      i += 1;
      continue;
    }
    if (inCharClass && ch === 0x5d /* ] */) {
      inCharClass = false;
      i += 1;
      continue;
    }
    if (!inCharClass && ch === 0x28 /* ( */ && pattern.charCodeAt(i + 1) === 0x3f /* ? */) {
      const look = pattern.slice(i + 2, i + 4);
      if (look.startsWith("=") || look.startsWith("!") || look === "<=" || look === "<!") return true;
    }
    if (ch >= 0xd800 && ch <= 0xdbff) {
      const low = pattern.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        i += 2;
        continue;
      }
      return true;
    }
    if (ch >= 0xdc00 && ch <= 0xdfff) return true;
    i += 1;
  }
  try {
    new RegExp(pattern, "u");
    return false;
  } catch {
    return true;
  }
}

const isEmptyRecord = (value: unknown): boolean => Boolean(record(value) && Object.keys(value as RecordValue).length === 0);

/** 在发送给网关前剔除语法非法或含 UTF-16 代理码位的正则约束；若无变更则原引用返回。 */
export function sanitizeWireSchema(schema: RecordValue): RecordValue {
  const visit = (value: unknown): unknown => {
    if (Array.isArray(value)) {
      let changed = false;
      const mapped = value.map((item) => {
        const next = visit(item);
        if (next !== item) changed = true;
        return next;
      });
      return changed ? mapped : value;
    }
    const node = record(value);
    if (!node) return value;
    let changed = false;
    const entries: [string, unknown][] = [];
    for (const [key, item] of Object.entries(node)) {
      if (key === "pattern" && typeof item === "string" && isInvalidWireRegexPattern(item)) {
        changed = true;
        continue;
      }
      const childMap = record(item);
      if (schemaMaps.has(key) && childMap) {
        let mapChanged = false;
        const nextMap: [string, unknown][] = [];
        for (const [name, child] of Object.entries(childMap)) {
          if (key === "patternProperties" && isInvalidWireRegexPattern(name)) {
            mapChanged = true;
            continue;
          }
          const nextChild = record(child) ? visit(child) : child;
          if (nextChild !== child) mapChanged = true;
          nextMap.push([name, nextChild]);
        }
        if (mapChanged) {
          changed = true;
          entries.push([key, Object.fromEntries(nextMap)]);
        } else {
          entries.push([key, item]);
        }
        continue;
      }
      if (key === "allOf" && Array.isArray(item)) {
        let listChanged = false;
        const nextList: unknown[] = [];
        for (const branch of item) {
          const hadKeys = Boolean(record(branch) && Object.keys(branch as RecordValue).length > 0);
          const nextBranch = visit(branch);
          if (nextBranch !== branch) listChanged = true;
          // 仅移除原本有约束、因非法正则剥离后退化为空对象 `{}` 的分支
          if (hadKeys && isEmptyRecord(nextBranch)) {
            listChanged = true;
            continue;
          }
          nextList.push(nextBranch);
        }
        if (listChanged) {
          changed = true;
          if (nextList.length > 0) entries.push([key, nextList]);
        } else {
          entries.push([key, item]);
        }
        continue;
      }
      if (schemaValues.has(key)) {
        const nextItem = visit(item);
        if (nextItem !== item) changed = true;
        entries.push([key, nextItem]);
        continue;
      }
      entries.push([key, item]);
    }
    return changed ? Object.fromEntries(entries) : value;
  };
  return visit(schema) as RecordValue;
}

function project(value: unknown, drop: (keyword: string, value: unknown) => boolean): unknown {
  if (Array.isArray(value)) return value.map((item) => project(item, drop));
  const node = record(value);
  if (!node) return value;
  const entries: [string, unknown][] = [];
  for (const [key, item] of Object.entries(node)) {
    if (drop(key, item)) continue;
    const childMap = record(item);
    if (schemaMaps.has(key) && childMap) {
      entries.push([key, Object.fromEntries(Object.entries(childMap).map(([name, child]) => [name, record(child) ? project(child, drop) : child]))]);
      continue;
    }
    if (key === "allOf" && Array.isArray(item)) {
      const nextList = item
        .map((branch) => ({ hadKeys: Boolean(record(branch) && Object.keys(branch as RecordValue).length > 0), next: project(branch, drop) }))
        .filter(({ hadKeys, next }) => !(hadKeys && isEmptyRecord(next)))
        .map(({ next }) => next);
      if (nextList.length > 0) entries.push([key, nextList]);
      continue;
    }
    entries.push([key, schemaValues.has(key) ? project(item, drop) : item]);
  }
  return Object.fromEntries(entries);
}

function schemaError(error: string, status?: number) {
  // 401/403/404/429/5xx 属于鉴权、路由、限流或上游故障，绝非 Schema 拒绝；允许 400/422 及先回 200 再在 SSE 首帧推错误事件的网关。
  if (status !== undefined && status >= 400 && status !== 400 && status !== 422) return;
  const prefixed = /^(?:[^\r\n]*? API error \((?:400|422)\):\s*|(?:got status:\s*)?(?:400|422)(?:\s+Bad Request)?[\s.:]+|(?:Error Code\s+)?(?:invalid_function_parameters|invalid_request_error):\s*)([\s\S]+)$/i.exec(error)?.[1];
  const body = prefixed ?? (status === 400 || status === 422 ? error : undefined);
  const jsonCandidate = body ?? (status === undefined ? error : undefined);
  if (jsonCandidate) {
    try {
      const parsed = record(JSON.parse(jsonCandidate));
      const detail = record(parsed?.error) ?? parsed;
      const isBadRequestEnvelope = Boolean(body)
        || detail?.code === 400
        || detail?.code === 422
        || detail?.code === "invalid_function_parameters"
        || detail?.type === "invalid_request_error"
        || detail?.status === "INVALID_ARGUMENT";
      if (typeof detail?.message === "string" && isBadRequestEnvelope) {
        const param = typeof detail.param === "string" ? detail.param : typeof detail.field === "string" ? detail.field : "";
        return { message: detail.message, path: param };
      }
    } catch { /* 部分网关返回纯文本错误体 */ }
  }
  if (body) return { message: body, path: "" };
}

/**
 * 判断网关报错文本是否点名了某个具体字面量值。
 * 兼容原始文本、JSON 双重反斜杠转义（如单引号包裹的 `'^[^\\uD800-\\uDFFF]*$'`）、Python repr 与转义引号。
 */
function detailMentionsLiteral(detail: string, value: string): boolean {
  if (!value) return false;
  const slashEscaped = value.replaceAll("\\", "\\\\");
  const forms = new Set([
    value,
    JSON.stringify(value).slice(1, -1),
    slashEscaped,
    slashEscaped.replaceAll("'", "\\'"),
  ]);
  for (const form of forms) {
    if (
      detail.includes(`'${form}'`)
      || detail.includes(`"${form}"`)
      || detail.includes(`\`${form}\``)
      || detail.includes(`\\"${form}\\"`)
      || detail.includes(`\\'${form}\\'`)
    ) {
      return true;
    }
  }
  return false;
}

const normalizeSchemaPath = (value: string) =>
  value
    .replace(/^generatecontentrequest\./i, "")
    .replace(/\.custom\.(?=input_schema\b)/gi, ".")
    .replace(/\.(\d+)(?=\.|$|:)/g, "[$1]")
    .replaceAll("_", "")
    .toLowerCase();

export interface RejectedSchemaRepair {
  tool: WireTool;
  schema: RecordValue;
}

/** 识别被网关拒绝的 Schema 声明；若报错点名了具体非法字面量或网关全局不支持的关键字，同步清理同批次其他工具，避免逐个重试。 */
export function repairRejectedSchemas(error: string, tools: WireTool[], status?: number): RejectedSchemaRepair[] {
  const rejection = schemaError(error, status);
  if (!rejection) return [];
  const { message, path } = rejection;
  const named = /^invalid (?:input )?schema for (?:function|tool) ["'`]([^"'`]+)["'`]\s*:?[ \t]*/i.exec(message);
  const atPath = (text: string, tool: WireTool) => {
    if (!text) return false;
    const value = normalizeSchemaPath(text);
    const prefix = normalizeSchemaPath(tool.path);
    return value === prefix || value.startsWith(`${prefix}.`) || value.startsWith(`${prefix}[`) || value.startsWith(`${prefix}:`);
  };
  const matches = tools.filter((tool) => atPath(path, tool) || atPath(message, tool) || tool.name === named?.[1]);
  // 仅有路径不足以认定为 Schema 报错，必须包含明确的 Schema/关键字/正则拒绝语义，绝不拦截模型调用参数错误。
  if (!matches.length || (!named && !/\b(?:schema|keyword|pattern|regex|regular expression|not supported|not permitted|not allowed|unknown field|unknown name|unsupported)\b/i.test(message))) return [];
  const tool = matches[0]!;
  if (matches.some((other) => other.name !== tool.name || JSON.stringify(other.schema) !== JSON.stringify(tool.schema))) return [];
  const detail = named ? message.slice(named[0].length) : message;
  const unsupportedKeyword =
    /["'`]([\w$-]+)["'`]\s+is (?:not (?:supported|permitted|allowed|accepted)|unsupported)/i.exec(detail)?.[1]
    ?? /\b(?:unknown|unsupported|unrecognized|disallowed) (?:field|keyword|name|property)\s*:?\s*["'`]([\w$-]+)["'`]/i.exec(detail)?.[1]
    ?? /\badditional properties are not allowed\s*\([^)]*?["'`]([\w$-]+)["'`]/i.exec(detail)?.[1];
  const keyword = unsupportedKeyword ?? (/\b(?:pattern|regex|regular expression)\b/i.test(detail) ? "pattern" : undefined);

  const exactValues = new Set<string>();
  const matchesExactValue = (key: string, value: unknown): boolean => {
    if (key !== keyword || typeof value !== "string") return false;
    const hit = detailMentionsLiteral(detail, value);
    if (hit) exactValues.add(value);
    return hit;
  };

  const exact = keyword ? (project(tool.schema, matchesExactValue) as RecordValue) : undefined;
  const original = JSON.stringify(tool.schema);
  if (exact && JSON.stringify(exact) !== original) {
    const repaired: RejectedSchemaRepair[] = [{ tool, schema: exact }];
    if (exactValues.size > 0) {
      for (const candidate of tools) {
        if (candidate === tool) continue;
        const candidateOriginal = JSON.stringify(candidate.schema);
        const candidateFixed = project(candidate.schema, (key, value) => key === keyword && typeof value === "string" && exactValues.has(value)) as RecordValue;
        if (JSON.stringify(candidateFixed) !== candidateOriginal) {
          repaired.push({ tool: candidate, schema: candidateFixed });
        }
      }
    }
    return repaired;
  }

  // 若网关明确拒绝某个非核心 Schema 关键字本身（如 uniqueItems / x-mcp-header / $schema），同批工具中的同一关键字一并剥离。
  if (unsupportedKeyword && !core.has(unsupportedKeyword)) {
    const dropUnsupported = (key: string) => key === unsupportedKeyword;
    const schema = project(tool.schema, dropUnsupported) as RecordValue;
    if (JSON.stringify(schema) !== original) {
      const repaired: RejectedSchemaRepair[] = [{ tool, schema }];
      for (const candidate of tools) {
        if (candidate === tool) continue;
        const candidateOriginal = JSON.stringify(candidate.schema);
        const candidateFixed = project(candidate.schema, dropUnsupported) as RecordValue;
        if (JSON.stringify(candidateFixed) !== candidateOriginal) {
          repaired.push({ tool: candidate, schema: candidateFixed });
        }
      }
      return repaired;
    }
  }

  const schema = project(tool.schema, keyword && !core.has(keyword) ? (key) => key === keyword : (key) => !core.has(key)) as RecordValue;
  if (JSON.stringify(schema) !== original) return [{ tool, schema }];
  if (keyword) {
    const reduced = project(tool.schema, (key) => !core.has(key)) as RecordValue;
    if (JSON.stringify(reduced) !== original) return [{ tool, schema: reduced }];
  }
  return [];
}

export function repairRejectedSchema(error: string, tools: WireTool[], status?: number): RejectedSchemaRepair | undefined {
  return repairRejectedSchemas(error, tools, status)[0];
}
