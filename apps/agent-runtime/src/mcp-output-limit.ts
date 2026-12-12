import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DEFAULT_MAX_BYTES, formatSize, truncateHead, type ExtensionFactory } from "@earendil-works/pi-coding-agent";

type Part = { type: string; text?: string };

function head(text: string, maxBytes: number): string {
  const lines = truncateHead(text, { maxBytes, maxLines: Number.MAX_SAFE_INTEGER });
  if (lines.content) return lines.content;
  // One oversized line (typical for JSON): cut by characters within the byte budget.
  let cut = text.slice(0, maxBytes);
  while (Buffer.byteLength(cut, "utf8") > maxBytes) cut = cut.slice(0, Math.floor(cut.length * 0.9));
  return cut;
}

/**
 * MCP servers return whole pages or crawls as one text result. Like the built-in read and
 * shell tools, cap what enters the context and keep the full text in a file the model can
 * read. Calls made inside codemode scripts keep their full result for the script.
 */
export function mcpOutputLimitExtension(maxBytes = DEFAULT_MAX_BYTES, directory = path.join(tmpdir(), "qone-tool-output")): ExtensionFactory {
  return (pi) => {
    pi.on("tool_result", (event) => {
      if (!event.toolName.startsWith("mcp_") || event.parentToolCallId) return;
      const parts = event.content as Part[];
      const text = parts.filter((part) => part.type === "text").map((part) => part.text ?? "").join("\n");
      const total = Buffer.byteLength(text, "utf8");
      if (total <= maxBytes) return;
      mkdirSync(directory, { recursive: true });
      const file = path.join(directory, `${event.toolCallId.replace(/[^a-zA-Z0-9_-]/g, "_")}.txt`);
      writeFileSync(file, text, "utf8");
      const shown = head(text, maxBytes);
      const notice = `[Output truncated: showing the first ${formatSize(Buffer.byteLength(shown, "utf8"))} of ${formatSize(total)}. Full output: ${file} (read it with offset/limit or grep it).]`;
      return {
        content: [{ type: "text", text: `${shown}\n\n${notice}` }, ...event.content.filter((part) => part.type !== "text")],
        structuredContent: event.structuredContent,
      };
    });
  };
}
