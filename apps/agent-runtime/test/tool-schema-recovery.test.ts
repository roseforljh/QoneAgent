import { expect, test } from "bun:test";
import { isInvalidWireRegexPattern, repairRejectedSchema, repairRejectedSchemas, sanitizeWireSchema, wireTools } from "../src/tool-schema-recovery.js";

const schema = { type: "object", properties: { field: { type: "string", minLength: 3 } }, required: ["field"] };
const tools = wireTools("openai-responses", { input: [{ type: "tool_search_output", tools: [{ name: "first", parameters: schema }] }] });

test("an otherwise unspecified schema rejection uses the structural subset of only the named tool", () => {
  const repaired = repairRejectedSchema("merchant API error (400): Invalid schema for function 'first': not accepted", tools);
  expect(repaired?.schema).toEqual({ ...schema, properties: { field: { type: "string" } } });
  expect(schema.properties.field.minLength).toBe(3);
});

test("ordinary errors, wrong status, and unknown or ambiguous targets do not trigger schema retries", () => {
  const body = "Invalid schema for function 'first': 'minLength' is not permitted";
  for (const error of [
    body,
    `merchant API error (401): ${body}`,
    "400 Invalid arguments for tool 'first': not accepted",
    "400 Invalid schema for function 'other': 'minLength' is not permitted",
  ]) expect(repairRejectedSchema(error, tools)).toBeUndefined();
  expect(repairRejectedSchema(body, tools, 401)).toBeUndefined();
  expect(repairRejectedSchema(body, [...tools, { ...tools[0]!, schema: { type: "object" } }], 400)).toBeUndefined();
});

test("sanitizeWireSchema strips UTF-16 surrogate, lookaround, backref, and broken patterns while preserving valid ones", () => {
  expect(isInvalidWireRegexPattern(String.raw`^[^\uD800-\uDFFF]*$`)).toBe(true);
  expect(isInvalidWireRegexPattern(String.raw`^[^\u{D800}-\u{DFFF}]*$`)).toBe(true);
  expect(isInvalidWireRegexPattern(String.raw`^(?!undefined$|null$).*$`)).toBe(true);
  expect(isInvalidWireRegexPattern(String.raw`^([a-z]+)-\1$`)).toBe(true);
  expect(isInvalidWireRegexPattern("[unclosed")).toBe(true);
  expect(isInvalidWireRegexPattern(String.raw`^\\uD800$`)).toBe(false);
  expect(isInvalidWireRegexPattern(String.raw`^(?:foo|bar)[(?=]+$`)).toBe(false);
  expect(isInvalidWireRegexPattern("^😀$")).toBe(false);
  expect(isInvalidWireRegexPattern("^[a-f0-9]{64}$")).toBe(false);

  const input = {
    type: "object",
    properties: {
      expected_server_path: {
        type: "string",
        minLength: 1,
        allOf: [
          { pattern: String.raw`^[^\x00]*$` },
          { pattern: String.raw`^[^\uD800-\uDFFF]*$` },
          { pattern: String.raw`^\/` },
        ],
      },
      only_surrogate: { type: "string", allOf: [{ pattern: String.raw`^[^\uD800-\uDFFF]*$` }] },
      pattern: { type: "string", pattern: String.raw`^\\uD800$` },
      emoji: { type: "string", pattern: "^😀$" },
    },
    examples: [{ pattern: String.raw`^[^\uD800-\uDFFF]*$` }],
    additionalProperties: false,
  };
  const sanitized = sanitizeWireSchema(input);
  expect(sanitized).toEqual({
    type: "object",
    properties: {
      expected_server_path: {
        type: "string",
        minLength: 1,
        allOf: [{ pattern: String.raw`^[^\x00]*$` }, { pattern: String.raw`^\/` }],
      },
      only_surrogate: { type: "string" },
      pattern: { type: "string", pattern: String.raw`^\\uD800$` },
      emoji: { type: "string", pattern: "^😀$" },
    },
    examples: [{ pattern: String.raw`^[^\uD800-\uDFFF]*$` }],
    additionalProperties: false,
  });
  // 干净 Schema 必须保持原对象引用，零额外拷贝
  expect(sanitizeWireSchema(sanitized)).toBe(sanitized);
});

test("matches gateway single-quoted double-escaped regex errors across all sibling tools (exact oc API error reproduction)", () => {
  const badPattern = String.raw`^[^\uD800-\uDFFF]*$`;
  const makeBinarySchema = () => ({
    type: "object",
    properties: {
      expected_catalog_digest: { type: "string", pattern: "^[a-f0-9]{64}$" },
      expected_server_path: {
        type: "string",
        minLength: 1,
        allOf: [{ pattern: String.raw`^[^\x00]*$` }, { pattern: badPattern }, { pattern: String.raw`^\/` }],
      },
    },
    additionalProperties: false,
  });
  const payloadTools = Array.from({ length: 80 }, (_, index) =>
    index >= 66 && index <= 79
      ? { type: "function", name: index === 78 ? "mcp_mcp-rea_binary_session" : `mcp_mcp-rea_tool_${index}`, parameters: makeBinarySchema() }
      : { type: "function", name: `core_tool_${index}`, parameters: { type: "object", properties: { q: { type: "string", pattern: "^[a-z]+$" } } } },
  );
  const wire = wireTools("openai-responses", { tools: payloadTools });
  // 与线上报错一字不差的 JSON 字符串（JSON 内为四个反斜杠 `\\\\uD800`）
  const rawError = `oc API error (400): {"message":"Invalid schema for function 'mcp_mcp-rea_binary_session': '^[^\\\\\\\\uD800-\\\\\\\\uDFFF]*$' is not a 'regex'.","type":"invalid_request_error","param":"tools[78].parameters","code":"invalid_function_parameters"}`;
  const fixes = repairRejectedSchemas(rawError, wire);
  expect(fixes).toHaveLength(14);
  // 同时验证 param 为空且用转义双引号 + request_id 后缀的另一类网关报错格式
  const rawErrorVariant2 = `oc API error (400): {"message":"Invalid schema for function 'mcp_mcp-rea_binary_session': \\"^[^\\\\\\\\uD800-\\\\\\\\uDFFF]*$\\" is not a \\"regex\\" (request_id: ea55897b-2435-446c-b8e3-9f01ab56f5f4)","type":"invalid_request_error","param":"","code":"invalid_request_error"}`;
  expect(repairRejectedSchemas(rawErrorVariant2, wire)).toHaveLength(14);
  for (const fix of fixes) {
    expect(fix.schema).toEqual({
      type: "object",
      properties: {
        expected_catalog_digest: { type: "string", pattern: "^[a-f0-9]{64}$" },
        expected_server_path: {
          type: "string",
          minLength: 1,
          allOf: [{ pattern: String.raw`^[^\x00]*$` }, { pattern: String.raw`^\/` }],
        },
      },
      additionalProperties: false,
    });
  }
});

test("handles Anthropic dot paths, Google status prefixes, SSE 200 error events, and batch unsupported keywords", () => {
  const anthropicWire = wireTools("anthropic-messages", {
    tools: [
      { name: "t0", input_schema: { type: "object", properties: { a: { type: "string", "x-mcp-header": "H1" } } } },
      { name: "t1", input_schema: { type: "object", properties: { b: { type: "string", "x-mcp-header": "H2", minLength: 2 } } } },
    ],
  });
  const anthropicFixes = repairRejectedSchemas(
    `400 {"type":"error","error":{"type":"invalid_request_error","message":"tools.1.custom.input_schema: unknown field 'x-mcp-header'"}}`,
    anthropicWire,
  );
  expect(anthropicFixes).toHaveLength(2);
  expect(anthropicFixes[0]!.schema).toEqual({ type: "object", properties: { b: { type: "string", minLength: 2 } } });
  expect(anthropicFixes[1]!.schema).toEqual({ type: "object", properties: { a: { type: "string" } } });

  const sseFixes = repairRejectedSchemas(
    `Error Code invalid_function_parameters: Invalid schema for function 'first': 'minLength' is not permitted`,
    tools,
    200,
  );
  expect(sseFixes).toHaveLength(1);
  expect(sseFixes[0]!.schema).toEqual({ ...schema, properties: { field: { type: "string" } } });
});

