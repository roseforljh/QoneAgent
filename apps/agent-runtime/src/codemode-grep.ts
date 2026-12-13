import { createGrepTool, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { parse, type Token } from "acorn";

/** Recover regex escapes JS consumed (including \b decoded as backspace). No eval,
 * interpolation, path changes, or guessing a pattern from the error message. */
export function sourcePattern(code: string, pattern: string): string | undefined {
  const tokens: Token[] = [];
  try {
    parse(code, { ecmaVersion: "latest", allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true, onToken: tokens });
  } catch { return; }
  let found: string | undefined;
  for (const [i, token] of tokens.entries()) {
    if (!("value" in token) || token.value !== pattern) continue;
    const quoted = token.type.label === "string";
    if (!quoted && !(token.type.label === "template" && tokens[i - 1]?.type.label === "`" && tokens[i + 1]?.type.label === "`")) continue;
    const raw = code.slice(token.start + Number(quoted), token.end - Number(quoted));
    if (found !== undefined && raw !== found) return;
    found = raw;
  }
  if (!found || found === pattern || found.includes("\\\\") || !/\\[([]/.test(found)) return;
  const decoded = found.replace(/\\([()[\]{}.+*?|^$/sSdDwWbB])/g, (_, ch) => ch === "b" ? "\b" : ch);
  if (decoded === pattern) return found;
}

/** Prove an opening group is unmatched in the simple subset shared by JS and rg.
 * Leave escapes, nested classes, extended mode and unfamiliar syntax to rg. */
export function unclosedGroup(pattern: string): boolean {
  if (!pattern.includes("(") || pattern.includes("\\") || /\(\?(?!:)|\[\^?\]/.test(pattern)) return false;
  let depth = 0, inClass = false;
  for (const ch of pattern) {
    if (ch === "[") {
      if (inClass) return false;
      inClass = true;
    } else if (ch === "]") {
      if (!inClass) return false;
      inClass = false;
    } else if (!inClass && ch === "(") depth++;
    else if (!inClass && ch === ")" && --depth < 0) return false;
  }
  return depth > 0 && !inClass;
}

/** Correct the nested argument before permission checks, not the enclosing script.
 * For ambiguous syntax, only retry a read-only search if rg confirms the failure. */
export function codemodeGrep(cwd: string) {
  const grep = createGrepTool(cwd);
  const scripts = new Map<string, { code: string; repaired?: boolean }>();
  const extension: ExtensionFactory = (pi) => {
    let reported = false;
    pi.on("before_agent_start", () => { scripts.clear(); reported = false; });
    pi.on("tool_call", (event) => {
      if (event.toolName === "codemode" && typeof event.input.code === "string") {
        scripts.set(event.toolCallId, { code: event.input.code });
      }
      if (event.toolName !== "grep" || !event.parentToolCallId || event.input.literal) return;
      const script = scripts.get(event.parentToolCallId);
      const pattern = event.input.pattern;
      if (!script || typeof pattern !== "string" || !unclosedGroup(pattern)) return;
      const restored = sourcePattern(script.code, pattern);
      if (!restored) return;
      event.input.pattern = restored;
      script.repaired = true;
    });
    pi.on("tool_result", (event) => {
      if (event.toolName !== "codemode") return;
      const script = scripts.get(event.toolCallId);
      scripts.delete(event.toolCallId);
      if (!script?.repaired || reported) return;
      reported = true;
      return {
        content: [...event.content, { type: "text", text: "grep restored JS-dropped regex escapes. Use String.raw next time." }],
        structuredContent: event.structuredContent,
      };
    });
  };
  const execute: typeof grep.execute = async (id, input, signal, ...rest) => {
    try { return await grep.execute(id, input, signal, ...rest); }
    catch (error) {
      if (input.literal || signal?.aborted || !(error instanceof Error) || !/regex parse error:[\s\S]*error: unclosed (?:group|character class)/i.test(error.message)) throw error;
      const separator = id.lastIndexOf("/");
      if (separator < 0) throw error;
      const script = scripts.get(id.slice(0, separator));
      if (!script) throw error;
      const pattern = sourcePattern(script.code, input.pattern);
      if (!pattern) throw error;
      try {
        const result = await grep.execute(id, { ...input, pattern }, signal, ...rest);
        script.repaired = true;
        return result;
      } catch (retryError) { throw signal?.aborted ? retryError : error; }
    }
  };
  return { tool: { ...grep, execute }, extension };
}
