import type { ThreadMessage } from "@assistant-ui/react";

// During a run the user and assistant are separate blocks. The user block must
// stay laid out even when an instant jump starts far outside the visible range.
export function activeThreadAnchorId(messages: readonly ThreadMessage[], running: boolean) {
  const user = messages.at(-2);
  return running && user?.role === "user" && messages.at(-1)?.role === "assistant" ? user.id : undefined;
}

export function createMessageStructureSelector(includeSettledContent = false) {
  let previous: readonly ThreadMessage[] = [];
  const details = (message: ThreadMessage) => message as ThreadMessage & {
    parentId?: string | null;
    status?: { type?: string };
  };
  return (messages: readonly ThreadMessage[]) => {
    if (previous.length === messages.length && messages.every((message, index) => {
      const saved = previous[index]!;
      const savedDetails = details(saved);
      const nextDetails = details(message);
      return saved.id === message.id && saved.role === message.role && savedDetails.parentId === nextDetails.parentId
        && saved.createdAt.getTime() === message.createdAt.getTime()
        && savedDetails.status?.type === nextDetails.status?.type
        // An agent communication marker decides whether the row pairs with a
        // reply, so a metadata-only change must still produce a new structure.
        && Boolean(saved.metadata?.custom?.qoneAgentCommunication) === Boolean(message.metadata?.custom?.qoneAgentCommunication)
        && (!includeSettledContent || nextDetails.status?.type === "running" || saved.content === message.content && saved.attachments === message.attachments);
    })) return previous;
    previous = messages;
    return previous;
  };
}
