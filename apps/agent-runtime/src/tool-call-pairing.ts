import type { Message } from "@earendil-works/pi-ai";

/**
 * Every model API requires each tool result to directly follow the one call it answers, under an id
 * used once. Stored history cannot promise that: runtimes save parallel calls in arrival order, turns
 * abort, compaction cuts, and gateways reuse ids. This is the single rule that restores it, whatever
 * produced the history. Calls without a result are left to Pi, which answers them itself.
 *
 * Items that are already valid keep their identity and order, and so their cached prompt prefix.
 */
export function pairToolMessages<T>(
  items: readonly T[],
  read: (item: T) => { role: string } | undefined,
  write: (item: T, message: Message) => T,
): T[] {
  const groups: T[][] = [];
  const usedIds = new Set<string>();
  // A reused id belongs to the latest call that is still waiting for its result.
  const open = new Map<string, { group: T[]; id: string }>();
  for (const item of items) {
    const message = read(item) as Message | undefined;
    if (message?.role === "toolResult") {
      const call = open.get(message.toolCallId);
      if (!call) continue;
      open.delete(message.toolCallId);
      call.group.push(call.id === message.toolCallId ? item : write(item, { ...message, toolCallId: call.id }));
      continue;
    }
    const group: T[] = [];
    groups.push(group);
    if (message?.role !== "assistant" || !Array.isArray(message.content)) {
      group.push(item);
      continue;
    }
    // Pi never sends failed or aborted assistant messages, so nothing may answer their calls.
    const unsent = message.stopReason === "error" || message.stopReason === "aborted";
    const content = message.content.map((block) => {
      if (block?.type !== "toolCall") return block;
      if (unsent) {
        open.delete(block.id);
        return block;
      }
      let id = block.id;
      for (let use = 2; usedIds.has(id); use++) id = `r${use}_${block.id}`;
      usedIds.add(id);
      open.set(block.id, { group, id });
      return id === block.id ? block : { ...block, id };
    });
    group.push(content.some((block, index) => block !== message.content[index]) ? write(item, { ...message, content }) : item);
  }
  return groups.flat();
}
