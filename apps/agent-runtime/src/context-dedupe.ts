import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Runtime context blocks that repeat verbatim across turns. */
export function contextBlockPatterns(literals: readonly string[] = []): RegExp[] {
  return [
    /<qone-model-capabilities\b[^>]*\/>/g,
    /<qone-web-access-memory>[\s\S]*?<\/qone-web-access-memory>/g,
    ...literals.filter(Boolean).map((literal) => new RegExp(escape(literal), "g")),
  ];
}

type Part = { type: string; text?: string };
const textOf = (message: unknown): string => {
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  return Array.isArray(content) ? content.map((part: Part) => part.type === "text" ? part.text ?? "" : "").join("\n") : "";
};

/** The newest copy of each block kind still in the model context. */
function latestBlocks(retained: readonly unknown[], patterns: readonly RegExp[]): (string | undefined)[] {
  return patterns.map((pattern) => {
    for (let index = retained.length - 1; index >= 0; index--) {
      const found = textOf(retained[index]).match(pattern);
      if (found?.length) return found.at(-1);
    }
    return undefined;
  });
}

/** Removes blocks whose newest retained copy is identical; a changed block is kept whole. */
export function dedupeContextText(text: string, retained: readonly unknown[], patterns: readonly RegExp[]): string {
  const latest = latestBlocks(retained, patterns);
  let result = text;
  patterns.forEach((pattern, index) => {
    const previous = latest[index];
    if (previous === undefined) return;
    result = result.replace(new RegExp(`(?:${pattern.source})\\n?`, "g"), (match) => match.replace(/\n$/, "") === previous ? "" : match);
  });
  if (result !== text) result = result.replace(/\n+$/, "");
  return result;
}

/**
 * Runs after Pi's pre-prompt compaction, when the retained context is final. A block
 * already present verbatim in an earlier retained user message is dropped from the new
 * prompt; after compaction removes it, the next prompt carries it again.
 */
export function contextDedupeExtension(retained: () => readonly unknown[], literals: readonly string[] = []): ExtensionFactory {
  const patterns = contextBlockPatterns(literals);
  return (pi) => {
    pi.on("message_end", ({ message }) => {
      if (message.role !== "user") return;
      // Agent state already holds this message as its last entry (another handler may have
      // replaced the object passed here); compare only with earlier user messages.
      const all = retained();
      const earlier = all.slice(0, -1).filter((item) => item !== message && (item as { role?: string }).role === "user");
      if (!earlier.length) return;
      const content = message.content;
      if (typeof content === "string") {
        const text = dedupeContextText(content, earlier, patterns);
        return text === content ? undefined : { message: { ...message, content: text } };
      }
      let changed = false;
      const parts = content.map((part) => {
        if (part.type !== "text") return part;
        const text = dedupeContextText(part.text, earlier, patterns);
        if (text === part.text) return part;
        changed = true;
        return { ...part, text };
      });
      return changed ? { message: { ...message, content: parts } } : undefined;
    });
  };
}
