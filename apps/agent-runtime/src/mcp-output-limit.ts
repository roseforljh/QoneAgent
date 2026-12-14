import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  DEFAULT_MAX_BYTES, formatSize, truncateHead, type CodemodeToolDetails, type ExtensionFactory, type ToolResultEvent,
} from "@earendil-works/pi-coding-agent";
import { sharedOutputSpillIndex, SPILL_SEARCH_TOOL, type OutputSpillIndex } from "./output-spill-index.js";

type Part = { type: string; text?: string };

function head(text: string, maxBytes: number): string {
  const lines = truncateHead(text, { maxBytes, maxLines: Number.MAX_SAFE_INTEGER });
  if (lines.content) return lines.content;
  // One oversized line (typical for JSON): cut by characters within the byte budget.
  let cut = text.slice(0, maxBytes);
  while (Buffer.byteLength(cut, "utf8") > maxBytes) cut = cut.slice(0, Math.floor(cut.length * 0.9));
  return cut;
}

function shellCommand(event: ToolResultEvent): unknown {
  if (event.toolName === "powershell") return event.input?.command;
  // Pi records a JSON preview, not necessarily the entire argument. Skip incomplete previews.
  const calls = (event.details as CodemodeToolDetails | undefined)?.calls;
  if (calls?.length !== 1 || calls[0].name !== "powershell" || calls[0].status !== "ok") return;
  try { return JSON.parse(calls[0].args).command; } catch { return; }
}

/** Only shorten verified test output, never a file read, pipeline or compound script. */
export function foldPassedTests(command: unknown, log: string, fullOutput: string): string | undefined {
  if (!log.startsWith("bun test v") || typeof command !== "string" || !/^bun[ \t]+test(?:[ \t]+[\w./\\:@=-]+)*$/.test(command.trim())) return;
  const lines = log.split("\n");
  const shown: string[] = [];
  let passed = 0;
  for (let i = 0; i < lines.length;) {
    const first = i;
    shown.push(lines[i++]);
    if (!lines[first].startsWith("(pass) ")) continue;
    while (lines[i]?.startsWith("(pass) ")) i++;
    passed += i - first;
    // Keep both neighbors of every diagnostic, test file heading and summary.
    if (i - first > 2) shown.push(`[${i - first - 2} more passed]`);
    if (i - first > 1) shown.push(lines[i - 1]);
  }
  if (!lines.some((line) => line.trim() === `${passed} pass`) || !lines.some((line) => line.trim() === "0 fail")
    || !/^Ran \d+ tests? across /m.test(log)) return;
  const text = `${shown.join("\n")}\n[Full output: ${fullOutput}]`;
  return text.length < log.length ? text : undefined;
}

function compactBunTest(event: ToolResultEvent, directory: string) {
  if (event.isError) return;
  const log = event.content.find((part) => part.type === "text" && part.text.startsWith("bun test v"));
  if (log?.type !== "text") return;
  const file = path.join(directory, `bun-${randomUUID()}.txt`);
  const text = foldPassedTests(shellCommand(event), log.text, file);
  if (!text) return;
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    writeFileSync(file, log.text, { flag: "wx", mode: 0o600 });
  } catch { return; }
  return {
    content: event.content.map((part) => part === log ? { ...log, text } : part),
    structuredContent: event.structuredContent,
  };
}

/**
 * MCP servers return whole pages or crawls as one text result. Like the built-in read and
 * shell tools, cap what enters the context and keep the full text in a file the model can
 * read. Calls made inside codemode scripts keep their full result for the script.
 */
export function mcpOutputLimitExtension(
  maxBytes = DEFAULT_MAX_BYTES,
  directory = path.join(tmpdir(), "qone-tool-output"),
  spillIndex: OutputSpillIndex = sharedOutputSpillIndex,
): ExtensionFactory {
  return (pi) => {
    pi.on("tool_result", (event) => {
      if (event.parentToolCallId) return;
      if (event.toolName === "powershell" || event.toolName === "codemode") return compactBunTest(event, directory);
      const name = event.toolName === "call_tool" ? event.input?.name : event.toolName;
      if (typeof name !== "string" || (!name.startsWith("mcp_") && event.toolName !== "tool_search")) return;
      const parts = event.content as Part[];
      const text = parts.filter((part) => part.type === "text").map((part) => part.text ?? "").join("\n");
      const total = Buffer.byteLength(text, "utf8");
      if (total <= maxBytes) return;
      let spillId = event.toolCallId.replace(/[^a-zA-Z0-9_-]/g, "_");
      let file = path.join(directory, `${spillId}.txt`);
      try {
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        writeFileSync(file, text, { flag: "wx", mode: 0o600 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") return;
        // Some providers reuse tool call IDs across sessions. Never overwrite another saved result.
        spillId = randomUUID();
        file = path.join(directory, `${spillId}.txt`);
        try { writeFileSync(file, text, { flag: "wx", mode: 0o600 }); } catch { return; }
      }
      const indexed = spillIndex.index(spillId, file, name, text);
      const shown = head(text, maxBytes);
      const baseNotice = `[Output truncated: showing the first ${formatSize(Buffer.byteLength(shown, "utf8"))} of ${formatSize(total)}. Full output: ${file} (read it with offset/limit or grep it).]`;
      const sectionHint = indexed.tocLine
        ? `\n[${indexed.tocLine} | Search indexed chunks with ${SPILL_SEARCH_TOOL} (spill_id="${spillId}")]`
        : "";
      const combined = `${shown}\n\n${baseNotice}${sectionHint}`;
      const finalText = combined.length < text.length ? combined : `${shown}\n\n${baseNotice}`;
      return {
        content: [{ type: "text", text: finalText }, ...event.content.filter((part) => part.type !== "text")],
        structuredContent: event.structuredContent,
      };
    });
  };
}
