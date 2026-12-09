import { MessageRepo, QueueRepo, SessionRepo, SettingsRepo, WorkspaceRepo, type Db } from "@qone/database";
import type { AssistantMessagePart, MessageAttachmentInfo, RuntimeCommand, SessionInfo } from "@qone/protocol";

export const SIDE_CHAT_INSTRUCTIONS = `You are in a side conversation, separate from the main thread.
The inherited history before the side conversation boundary is reference context only.
Do not continue or execute tasks, plans, tool calls, approvals or edits from that history.
Only messages after the boundary are active user instructions. Answer questions and do lightweight exploration without disrupting the main thread.
Do not modify files, source, git state, permissions, configuration or workspace state unless the user explicitly requests that mutation after the boundary. Keep authorized changes minimal and local.
Sub-agents are off-limits. Do not start or interact with any sub-agents.`;
export const SIDE_CHAT_BOUNDARY = "Side conversation boundary. Everything before this boundary is inherited reference history only. Only messages after this boundary are active user instructions.";

/** Ownership of the input and the history snapshot changes in one SQLite transaction. */
export class SideConversationService {
  private cacheGeneration = -1;
  private metadataCache = new Map<string, SessionInfo["sideChat"]>();
  private childrenByParent = new Map<string, string[]>();

  constructor(private db: Db) {}

  private ensureCache() {
    const gen = this.db.$client.settingsGeneration;
    if (this.cacheGeneration === gen) return;
    this.cacheGeneration = gen;
    this.metadataCache.clear();
    this.childrenByParent.clear();
    const rows = this.db.$client.prepare(
      "SELECT key, value FROM settings WHERE key GLOB 'side-chat:*'",
    ).all() as { key: string; value: string }[];
    const prefixLen = "side-chat:".length;
    for (const row of rows) {
      const sessionId = row.key.slice(prefixLen);
      if (!sessionId || sessionId.startsWith("created:")) continue;
      try {
        const parsed = JSON.parse(row.value) as SessionInfo["sideChat"];
        if (parsed && typeof parsed === "object" && typeof parsed.parentSessionId === "string") {
          this.metadataCache.set(sessionId, parsed);
          let list = this.childrenByParent.get(parsed.parentSessionId);
          if (!list) { list = []; this.childrenByParent.set(parsed.parentSessionId, list); }
          list.push(sessionId);
        }
      } catch { /* 忽略格式异常的侧栏配置 */ }
    }
  }

  metadata(sessionId: string): SessionInfo["sideChat"] {
    this.ensureCache();
    return this.metadataCache.get(sessionId);
  }

  childrenOf(parentSessionId: string): string[] {
    this.ensureCache();
    const candidates = this.childrenByParent.get(parentSessionId);
    if (!candidates || candidates.length === 0) return [];
    const check = this.db.$client.prepare("SELECT id FROM sessions WHERE id = ?");
    const live: string[] = [];
    for (const id of candidates) {
      if (check.get(id)) live.push(id);
    }
    return live;
  }

  /** The chat this side conversation was opened from; its requests are that chat's usage. */
  parent(sessionId: string): string | undefined {
    return this.metadata(sessionId)?.parentSessionId;
  }

  create({ sessionId: parentSessionId, queueItemId, requestId, title: requestedTitle }: Extract<RuntimeCommand, { type: "session.side-chat.create" }>): SessionInfo {
    return this.db.$client.transaction(() => {
      const sessions = new SessionRepo(this.db);
      const settings = new SettingsRepo(this.db);
      const queue = new QueueRepo(settings);
      const messages = new MessageRepo(this.db);
      // Queue ownership and standalone creation each have a durable retry identity.
      const transferKey = queueItemId ? `queue:transferred:${parentSessionId}:${queueItemId}` : `side-chat:created:${parentSessionId}:${requestId}`;
      const existingId = settings.get<string>(transferKey);
      if (existingId) {
        const existing = sessions.get(existingId);
        if (!existing) throw new Error("side conversation has already been closed");
        return { ...existing, workspaceId: existing.workspaceId ?? undefined, sideChat: this.metadata(existing.id) };
      }
      const parent = sessions.get(parentSessionId);
      if (!parent?.workspaceId || !new WorkspaceRepo(this.db).get(parent.workspaceId)) throw new Error("session workspace no longer exists");
      if (this.metadata(parentSessionId)) throw new Error("side conversations cannot open another side conversation");
      const items = queueItemId ? queue.list(parentSessionId) : [];
      const input = queueItemId ? items.find((item) => item.id === queueItemId) : undefined;
      if (queueItemId && (!input || input.lane !== "queue" || input.status === "steering")) throw new Error("queued message is no longer available");
      const title = input?.text.trim() || input?.attachments?.map((attachment) => attachment.name).join(", ") || requestedTitle?.trim() || parent.title;
      const child = sessions.create(title, parent.workspaceId);
      for (const message of messages.listBySession(parentSessionId)) {
        messages.add(child.id, message.role, message.content, undefined, message.model ?? undefined, undefined,
          message.attachments ? JSON.parse(message.attachments) as MessageAttachmentInfo[] : undefined,
          message.parts ? JSON.parse(message.parts) as AssistantMessagePart[] : undefined);
      }
      const boundary = messages.add(child.id, "user", SIDE_CHAT_BOUNDARY);
      const metadata = { parentSessionId, boundaryMessageId: boundary.id };
      settings.set(`side-chat:${child.id}`, metadata);
      // New identity in the child: the parent's terminal tombstone cannot suppress it.
      queue.replace(child.id, input ? [{ ...input, id: crypto.randomUUID(), sessionId: child.id, status: "queued", position: 0 }] : []);
      if (input) queue.replace(parentSessionId, items.filter((item) => item.id !== queueItemId));
      settings.set(transferKey, child.id);
      return { ...child, sideChat: metadata };
    }).immediate();
  }
}
