import { Type } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { MessageRepo, SessionRepo } from "@qone/database";
import type { AgentCommunicationInfo, AssistantMessagePart } from "@qone/protocol";
import { SUBAGENT_AGENT_MESSAGE_MARKER } from "./subagent-notifications.js";
import { compactionPartIndex } from "./compaction-position.js";
import type { BackgroundRunOptions } from "./background-shell.js";

export const PEER_SESSIONS_TOOL = "project_sessions";
export const PEER_MESSAGE_TOOL = "message_session";

// Only a retry path: a conversation that is starting or compacting takes input within a moment.
const RETRY_MS = 1000;
const LIST_LIMIT = 20;
const RECENT_ROWS = 16;
const TEXT_CHARS = 600;
const ARG_CHARS = 160;
const READ_CHARS = 12_000;

type Delivery = "live" | "woke" | "pending";
type Outgoing = { prompt: string; content: string; communication: AgentCommunicationInfo; settle: (delivery: Delivery | Error) => void };

export interface PeerSessionHost {
  sessions: Pick<SessionRepo, "get" | "listNonExecution">;
  messages: Pick<MessageRepo, "add" | "displayPage">;
  isSideConversation(sessionId: string): boolean;
  activeRunId(sessionId: string): string | undefined;
  /** Running, starting or otherwise unable to start a new turn. */
  busy(sessionId: string): boolean;
  liveParts(runId: string): readonly AssistantMessagePart[] | undefined;
  /** Queue into the running turn at its next step; true when accepted. */
  queueLive(sessionId: string, prompt: string, runId: string): boolean;
  /** Start a turn of an idle conversation that handles the message; the error when it could not start. */
  wake(sessionId: string, fromSessionId: string, prompt: string, content: string, communication: AgentCommunicationInfo): Promise<string | undefined>;
  publish(sessionId: string): void;
}

/**
 * Options for waking a conversation that has not run since startup: permissions come from the
 * sender, the model stays the conversation's own. The sender's model would replay the whole
 * history to another provider, and its thinking level belongs to that model.
 */
export function restartedRunOptions(sender: BackgroundRunOptions | undefined, ownModel: string | null | undefined): BackgroundRunOptions {
  return { ...sender, serverIds: undefined, ...(ownModel && ownModel !== sender?.model ? { model: ownModel, thinking: undefined } : {}) };
}

const clip = (text: string, max: number) => {
  const value = text.replace(/\s+/g, " ").trim();
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
};

const age = (at: number) => {
  const minutes = Math.round((Date.now() - at) / 60_000);
  return minutes < 1 ? "just now" : minutes < 60 ? `${minutes}m ago` : minutes < 1440 ? `${Math.round(minutes / 60)}h ago` : `${Math.round(minutes / 1440)}d ago`;
};

/** The arguments that say what a call touched: paths, commands, patterns, URLs. */
function briefArgs(args: unknown): string {
  if (!args || typeof args !== "object") return args === undefined ? "" : clip(String(args), ARG_CHARS);
  const record = args as Record<string, unknown>;
  const keys = ["path", "file_path", "paths", "command", "pattern", "url", "server", "sessionId", "runId", "title"].filter((key) => record[key] !== undefined);
  return clip(keys.length ? keys.map((key) => `${key}=${typeof record[key] === "string" ? record[key] : JSON.stringify(record[key])}`).join(" ") : JSON.stringify(args), ARG_CHARS);
}

function partLines(parts: readonly AssistantMessagePart[], fallback: string): string[] {
  const lines = parts.flatMap((part) => part.type === "tool-call"
    ? [`  - ${part.toolName} ${briefArgs(part.args)}${part.isError ? " (failed)" : part.result === undefined ? " (running)" : ""}`]
    : part.type === "text" && part.text.trim() ? [`assistant: ${clip(part.text, TEXT_CHARS)}`] : []);
  return lines.length || !fallback.trim() ? lines : [`assistant: ${clip(fallback, TEXT_CHARS)}`];
}

const parse = <T>(value: string | null | undefined): T | undefined => value ? JSON.parse(value) as T : undefined;

/**
 * Conversations of one project working side by side: each can see what the
 * others are doing and message them. A message reaches a running conversation
 * at its next step and starts a turn in an idle one, as a card in its execution.
 */
export class PeerSessions {
  private readonly outbox = new Map<string, Outgoing[]>();
  private readonly flushing = new Set<string>();
  private readonly retries = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(private readonly host: PeerSessionHost) {}

  private peers(sessionId: string) {
    const self = this.host.sessions.get(sessionId);
    if (!self?.workspaceId) return [];
    return this.host.sessions.listNonExecution(self.workspaceId).filter((session) => session.id !== sessionId && !this.host.isSideConversation(session.id));
  }

  private peer(sessionId: string, targetId: string) {
    const target = this.peers(sessionId).find((session) => session.id === targetId);
    if (!target) throw new Error(`No other conversation ${targetId} in this project. Call ${PEER_SESSIONS_TOOL}({"sessionId":""}) to list valid IDs.`);
    return target;
  }

  private lastRequest(sessionId: string): string | undefined {
    const row = this.host.messages.displayPage(sessionId, 6).rows.filter((message) => message.role === "user" && !message.communication).at(-1);
    return row ? clip(row.content, 200) : undefined;
  }

  list(sessionId: string) {
    return this.peers(sessionId).slice(0, LIST_LIMIT).map((session) => ({
      sessionId: session.id, title: session.title, status: this.host.busy(session.id) ? "running" : "idle",
      lastActive: age(session.updatedAt), lastRequest: this.lastRequest(session.id),
    }));
  }

  read(sessionId: string, targetId: string) {
    const target = this.peer(sessionId, targetId);
    const runId = this.host.activeRunId(targetId);
    const lines: string[] = [];
    for (const row of this.host.messages.displayPage(targetId, RECENT_ROWS).rows) {
      const communication = parse<AgentCommunicationInfo>(row.communication);
      if (row.role === "user") {
        if (!communication?.backgroundJobId) lines.push(communication ? `message from ${communication.fromTitle}: ${clip(row.content, TEXT_CHARS)}` : `user: ${clip(row.content, TEXT_CHARS)}`);
      } else if (row.role === "assistant") lines.push(...partLines(parse<AssistantMessagePart[]>(row.parts) ?? [], row.content));
    }
    if (runId) lines.push("now:", ...partLines(this.host.liveParts(runId) ?? [], ""));
    let activity = lines.join("\n");
    if (activity.length > READ_CHARS) activity = `…${activity.slice(-READ_CHARS)}`;
    return { sessionId: targetId, title: target.title, status: runId || this.host.busy(targetId) ? "running" : "idle", lastActive: age(target.updatedAt), activity };
  }

  send(sessionId: string, targetId: string, message: string): Promise<{ delivery: Delivery; title: string }> {
    const content = message.trim();
    if (!content) throw new Error("Message text is required");
    const target = this.peer(sessionId, targetId);
    const from = this.host.sessions.get(sessionId)!;
    const communication: AgentCommunicationInfo = { fromId: sessionId, fromTitle: from.title, toId: targetId, toTitle: target.title, peerSessionId: sessionId };
    const prompt = [
      SUBAGENT_AGENT_MESSAGE_MARKER,
      `Message from the conversation "${from.title}" (sessionId=${sessionId}) working in the same project:`,
      "",
      content,
      "",
      `To answer or coordinate, call ${PEER_MESSAGE_TOOL} with that sessionId. Do not reply only to acknowledge or thank.`,
    ].join("\n");
    return new Promise((resolve, reject) => {
      const queue = this.outbox.get(targetId) ?? [];
      queue.push({ prompt, content, communication, settle: (delivery) => delivery instanceof Error ? reject(delivery) : resolve({ delivery, title: target.title }) });
      this.outbox.set(targetId, queue);
      void this.flush(targetId);
    });
  }

  /** Delivers in send order; anything the conversation cannot take yet is retried. */
  private async flush(targetId: string): Promise<void> {
    if (this.flushing.has(targetId)) return;
    this.flushing.add(targetId);
    const queue = this.outbox.get(targetId) ?? [];
    try {
      while (queue.length) {
        if (!this.host.sessions.get(targetId)) { queue.length = 0; break; }
        const item = queue[0]!;
        const runId = this.host.activeRunId(targetId);
        if (runId && this.host.queueLive(targetId, item.prompt, runId)) {
          // The card sits in the running reply where the message arrived.
          this.host.messages.add(targetId, "user", item.content, runId, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
            { ...item.communication, partIndex: compactionPartIndex(this.host.liveParts(runId) ?? []) });
          this.host.publish(targetId);
          queue.shift();
          item.settle("live");
          continue;
        }
        if (!this.host.busy(targetId)) {
          const error = await this.host.wake(targetId, item.communication.fromId, item.prompt, item.content, item.communication);
          // Losing a start race to another turn is retried; any other failure is the sender's to handle.
          if (!error || !this.host.busy(targetId)) {
            queue.shift();
            item.settle(error ? new Error(`The conversation could not start a turn: ${error}`) : "woke");
            continue;
          }
        }
        item.settle("pending");
        if (!this.retries.has(targetId)) this.retries.set(targetId, setTimeout(() => { this.retries.delete(targetId); void this.flush(targetId); }, RETRY_MS));
        break;
      }
    } finally {
      this.flushing.delete(targetId);
      if (!queue.length) this.outbox.delete(targetId);
    }
  }

  tools(sessionId: string): ToolDefinition[] {
    if (this.host.isSideConversation(sessionId) || !this.host.sessions.get(sessionId)?.workspaceId) return [];
    const json = (value: object) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }], details: value });
    return [{
      name: PEER_SESSIONS_TOOL,
      label: "Project conversations",
      description: "List the other conversations in this project (sessionId, title, running or idle, latest request), or pass sessionId to read what one is doing: its recent requests, replies and tool calls with the files and commands they touched. Check it when shared state changes unexpectedly (tests or builds fail in code you did not touch, files change under you, ports or locks are taken) before assuming the cause is yours.",
      parameters: Type.Object({ sessionId: Type.Optional(Type.String({ maxLength: 128, description: 'Omit or pass "" to list conversations. To read one, use its exact sessionId from the list.' })) }),
      execute: async (_toolCallId, params) => {
        const targetId = (params as { sessionId?: string }).sessionId?.trim();
        return json(targetId ? this.read(sessionId, targetId) : { sessions: this.list(sessionId) });
      },
    }, {
      name: PEER_MESSAGE_TOOL,
      label: "Message conversation",
      description: "Send a message to another conversation in this project to coordinate, for example to tell it that its change breaks your tests and agree who fixes what. A running conversation reads it at its next step; an idle one starts a turn to handle it. Replies arrive in your conversation the same way, so keep working meanwhile. Be specific: files, errors, what you propose. Do not send acknowledgements or thanks.",
      parameters: Type.Object({ sessionId: Type.String({ minLength: 1, maxLength: 128 }), message: Type.String({ minLength: 1, maxLength: 8_000 }) }),
      executionMode: "sequential",
      execute: async (_toolCallId, params) => {
        const input = params as { sessionId: string; message: string };
        const { delivery, title } = await this.send(sessionId, input.sessionId, input.message);
        const status = delivery === "live" ? "Delivered; the conversation is running and reads it at its next step."
          : delivery === "woke" ? "Delivered; the conversation was idle and started a turn to handle it."
            : "Queued; the conversation is starting or compacting and receives it in a moment.";
        return { content: [{ type: "text" as const, text: `${status} Its reply will arrive in this conversation.` }], details: { sessionId: input.sessionId, title, delivery } };
      },
    }];
  }
}
