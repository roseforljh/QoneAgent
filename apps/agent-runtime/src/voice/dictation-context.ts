import type { MessageRepo, SessionRepo, WorkspaceRepo } from "@qone/database";

const MAX_CONTEXT_CHARS = 1500;
const MAX_MESSAGE_CHARS = 300;

/** Plain text of a message for topic hints: no code blocks or links, whitespace collapsed. */
function plain(text: string) {
  return text.replace(/```[\s\S]*?```/g, " ").replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/\s+/g, " ").trim();
}

/**
 * The conversation the user is dictating into, newest last, for choosing between homophones.
 * Only display text is read; tool output, attachments and raw model transcripts never leave the database.
 */
export function dictationContext(sessionId: string | undefined, repos: { sessions: SessionRepo; workspaces: WorkspaceRepo; messages: MessageRepo }) {
  const session = sessionId ? repos.sessions.get(sessionId) : undefined;
  if (!session) return "";
  const workspace = session.workspaceId ? repos.workspaces.get(session.workspaceId) : undefined;
  const lines: string[] = [];
  let used = 0;
  for (const row of repos.messages.visibleTextBySession(session.id, 8).reverse()) {
    const text = plain(row.content);
    if (!text) continue;
    const line = `${row.role === "user" ? "用户" : "助手"}：${[...text].slice(0, MAX_MESSAGE_CHARS).join("")}`;
    if (used + line.length > MAX_CONTEXT_CHARS) break;
    lines.unshift(line);
    used += line.length;
  }
  const header = [workspace?.name && `项目：${workspace.name}`,
    session.title && session.title !== "New session" && `会话标题：${session.title}`].filter(Boolean).join("；");
  return [header, ...lines].filter(Boolean).join("\n");
}
