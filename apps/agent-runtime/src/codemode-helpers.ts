import { parse, type AnyNode, type Token } from "acorn";

export const CODEMODE_HELPERS = "Define helpers as functions, not nested source strings. For reuse, store a self-contained arrow with store(key, fn.toString()); call fn directly in this script.";

// Require a single write and direct eval(load(key)) reads. Don't change data,
// locally redefined helpers or scripts that deliberately handle parse errors.
function usedAsCode(script: AnyNode, key: string, write: AnyNode): boolean {
  let found = false;
  function check(node: AnyNode, parent?: AnyNode): boolean {
    if (node.type === "TryStatement") return false;
    if (node.type === "Identifier" && ["store", "load", "eval"].includes(node.name)) {
      if (parent?.type !== "CallExpression" || parent.callee !== node) return false;
    }
    if (node.type === "CallExpression" && node.callee.type === "Identifier" && node !== write) {
      const arg = node.arguments[0];
      if (["load", "store"].includes(node.callee.name) && arg?.type !== "Literal") return false;
      if (arg?.type === "Literal" && arg.value === key) {
        if (node.callee.name === "store") return false;
        if (node.callee.name === "load") {
          if (node.start < write.end || parent?.type !== "CallExpression" || parent.callee.type !== "Identifier" ||
              parent.callee.name !== "eval" || parent.arguments.length !== 1 || parent.arguments[0] !== node) return false;
          found = true;
        }
      }
    }
    for (const value of Object.values(node)) {
      for (const child of Array.isArray(value) ? value : [value]) {
        if (child?.type && !check(child, node)) return false;
      }
    }
    return true;
  }
  return check(script) && found;
}

/** A template can decode \\n before eval parses the stored function. Only restore
 * line escapes inside strings or regex literals of an otherwise identical static arrow.
 * Never run the script to probe it, or retry after a tool might have run. */
export function repairStoredHelper(code: string): string {
  if (!code.includes("store") || !code.includes("eval") || !/\\[rn]/.test(code)) return code;
  try {
    const script = parse(code, { ecmaVersion: "latest", allowAwaitOutsideFunction: true, allowReturnOutsideFunction: true });
    for (const stmt of script.body) {
      if (stmt.type !== "ExpressionStatement" || stmt.expression.type !== "CallExpression") continue;
      const { callee, arguments: args } = stmt.expression;
      if (callee.type !== "Identifier" || callee.name !== "store" || args.length !== 2) continue;
      const [key, source] = args;
      if (key?.type !== "Literal" || typeof key.value !== "string" || source?.type !== "TemplateLiteral" || source.expressions.length) continue;
      const { raw, cooked } = source.quasis[0]!.value;
      if (!cooked || raw === cooked || !/\\[rn]/.test(raw)) continue;
      if (!usedAsCode(script, key.value, stmt.expression)) continue;
      try { parse(cooked, { ecmaVersion: "latest" }); continue; } catch { /* Check the source before template expansion. */ }
      const inner: Token[] = [];
      const { body } = parse(raw, { ecmaVersion: "latest", onToken: inner });
      if (body.length !== 1 || body[0]?.type !== "ExpressionStatement" || body[0].expression.type !== "ArrowFunctionExpression") continue;
      // Only restore escapes where a literal line break would be illegal.
      let decoded = "", cursor = 0;
      for (const token of inner) {
        if (token.type.label !== "string" && token.type.label !== "regexp") continue;
        decoded += raw.slice(cursor, token.start) + raw.slice(token.start, token.end).replaceAll("\\n", "\n").replaceAll("\\r", "\r");
        cursor = token.end;
      }
      if (decoded + raw.slice(cursor) !== cooked) continue;
      return code.slice(0, source.start) + JSON.stringify(raw) + code.slice(source.end);
    }
  } catch { /* Leave invalid or unsupported syntax to the sandbox. */ }
  return code;
}
