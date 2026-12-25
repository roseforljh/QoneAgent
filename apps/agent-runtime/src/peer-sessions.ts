import { Type } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { MessageRepo, SessionRepo } from "@qone/database";
import type { AgentCommunicationInfo, AssistantMessagePart } from "@qone/protocol";
import { SUBAGENT_AGENT_MESSAGE_MARKER } from "./subagent-notifications.js";
import { compactionPartIndex } from "./compaction-position.js";
import { extractTextContent } from "./pi-message-utils.js";
import { runtimeText } from "./runtime-localization.js";
import { createLogger } from "@qone/shared";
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
const MESSAGE_CHARS = 8_000;
const log = createLogger("peer-sessions");

type Kind = NonNullable<AgentCommunicationInfo["peerKind"]>;
/** What the receiving model does with each kind; a request must come back as a result. */
const GUIDANCE: Record<Kind, string> = {
  request: `The sender is waiting for the outcome. When the work is finished, or you cannot finish it, call ${PEER_MESSAGE_TOOL} with that sessionId and kind "result", and tell the user the outcome in your reply. An acknowledgement or progress note is not a result.`,
  result: "This is the outcome of work you asked for. Tell the user what came of it, then continue whatever was waiting for it. Do not reply to the sender only to acknowledge or thank.",
  info: `Take it into account and tell the user in your reply what it changes. Call ${PEER_MESSAGE_TOOL} with that sessionId only if the sender needs an answer, not to acknowledge or thank.`,
};

type Delivery = "live" | "woke" | "pending";
type Outgoing = { prompt: string; content: string; communication: AgentCommunicationInfo; settle: (delivery: Delivery | Error) => void };

export interface PeerSessionHost {
  sessions: Pick<SessionRepo, "get" | "listNonExecution">;
  messages: Pick<MessageRepo, "add" | "displayPage" | "listMetaBySession">;
  isSideConversation(sessionId: string): boolean;
  activeRunId(sessionId: string): string | undefined;
  /** Running, starting or otherwise unable to start a new turn. */
  busy(sessionId: string): boolean;
  liveParts(runId: string): readonly AssistantMessagePart[] | undefined;
  /** Queue into the running turn at its next step; true when accepted. */
  queueLive(sessionId: string, prompt: string, runId: string): boolean;
  /** The run reports when its model reads a queued message; otherwise the run itself waits until it has. */
  confirmsLive(runId: string): boolean;
  /** Background commands or an active goal will bring further turns, so the last answer is not final yet. */
  unfinished(sessionId: string): boolean;
  /** Start a turn of an idle conversation that handles the message; the error when it could not start. */
  wake(sessionId: string, fromSessionId: string, prompt: string, content: string, communication: AgentCommunicationInfo): Promise<string | undefined>;
  publish(sessionId: string): void;
}

/**
 * Options for waking a conversation with no saved options of its own: permissions come from the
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
  /** Queued into a running turn whose model has not read them yet. */
  private readonly unread = new Map<string, (Outgoing & { runId: string })[]>();
  /** Not read before their turn was stopped or failed; they open the next turn. */
  private readonly held = new Map<string, string[]>();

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

  send(sessionId: string, targetId: string, message: string, kind: Kind = "info"): Promise<{ delivery: Delivery; title: string }> {
    const content = message.trim();
    if (!content) throw new Error("Message text is required");
    const target = this.peer(sessionId, targetId);
    const from = this.host.sessions.get(sessionId)!;
    const communication: AgentCommunicationInfo = { fromId: sessionId, fromTitle: from.title, toId: targetId, toTitle: target.title, peerSessionId: sessionId, peerKind: kind };
    const prompt = [
      SUBAGENT_AGENT_MESSAGE_MARKER,
      `Message (${kind}) from the conversation "${from.title}" (sessionId=${sessionId}) working in the same project:`,
      "",
      content,
      "",
      GUIDANCE[kind],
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
        if (!this.host.sessions.get(targetId)) {
          for (const item of queue.splice(0)) item.settle(new Error("The conversation was deleted"));
          break;
        }
        const item = queue[0]!;
        const runId = this.host.activeRunId(targetId);
        if (runId && this.host.queueLive(targetId, item.prompt, runId)) {
          if (this.host.confirmsLive(runId)) this.unread.set(targetId, [...this.unread.get(targetId) ?? [], { ...item, runId }]);
          else this.addCard(targetId, runId, item);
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

  /** The card sits in the running reply where the model read the message. */
  private addCard(sessionId: string, runId: string, item: Outgoing) {
    this.host.messages.add(sessionId, "user", item.content, runId, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      { ...item.communication, partIndex: compactionPartIndex(this.host.liveParts(runId) ?? []) });
    this.host.publish(sessionId);
  }

  /** Messages a stopped or failed turn never read, for the conversation's next turn. */
  takeHeld(sessionId: string): string | undefined {
    const prompts = this.held.get(sessionId);
    this.held.delete(sessionId);
    return prompts?.join("\n\n");
  }

  observe(event: { type: string; payload?: unknown; sessionId?: string; runId?: string; scope?: string }): void {
    const { sessionId, runId, type } = event;
    if (!sessionId || !runId || event.scope === "subagent") return;
    const payload = event.payload as { message?: unknown } | undefined;
    if (type === "message.completed") {
      const unread = this.unread.get(sessionId);
      if (!unread || (payload?.message as { role?: string } | undefined)?.role !== "user") return;
      const text = extractTextContent(payload!.message);
      const index = unread.findIndex((item) => item.prompt === text);
      if (index >= 0) this.addCard(sessionId, runId, unread.splice(index, 1)[0]!);
      return;
    }
    if (type !== "agent.completed" && type !== "agent.failed" && type !== "agent.cancelled") return;
    const message = payload?.message as { content?: string; parts?: AssistantMessagePart[] } | string | undefined;
    const answer = typeof message === "object"
      ? (message.parts ?? []).flatMap((part) => part.type === "text" && part.text.trim() ? [part.text] : []).at(-1) || message.content?.trim() : undefined;
    const outcome = type === "agent.cancelled" ? runtimeText("peer.stopped")
      : type === "agent.failed" ? runtimeText("peer.failed", { error: typeof message === "string" ? message : "" })
        : answer || runtimeText("peer.no_answer");
    // After the run's own cleanup, which may pause its goal or continue with another turn.
    setTimeout(() => {
      try { this.runEnded(sessionId, runId, type, outcome); }
      catch (error) { log.warn("peer result check failed", { sessionId, runId, err: String(error) }); }
    }, 0);
  }

  /** Every peer message `sessionId` got, including those its model has not read yet, oldest first. */
  private received(sessionId: string): { fromId: string; kind?: Kind; at: number }[] {
    const waiting = [...this.unread.get(sessionId) ?? [], ...this.outbox.get(sessionId) ?? []].map((item) => ({ communication: item.communication, at: Date.now() }));
    return [...this.host.messages.listMetaBySession(sessionId).flatMap((row) => {
      const communication = parse<AgentCommunicationInfo>(row.communication);
      return communication?.peerSessionId ? [{ communication, at: row.createdAt }] : [];
    }), ...waiting].map(({ communication, at }) => ({ fromId: communication.fromId, kind: communication.peerKind, at }));
  }

  /** Nothing a peer sent or asked for is lost with the turn: unread messages are delivered again and requests get their outcome. */
  private runEnded(sessionId: string, runId: string, type: string, outcome: string): void {
    const unread = (this.unread.get(sessionId) ?? []).filter((item) => item.runId === runId);
    if (unread.length) this.unread.set(sessionId, this.unread.get(sessionId)!.filter((item) => item.runId !== runId));
    if (type === "agent.completed") {
      // They arrived while the last answer was closing. The sender already has its delivery receipt.
      if (unread.length) {
        this.outbox.set(sessionId, [...unread, ...this.outbox.get(sessionId) ?? []]);
        void this.flush(sessionId);
      }
    } else for (const item of unread) {
      this.addCard(sessionId, runId, item);
      this.held.set(sessionId, [...this.held.get(sessionId) ?? [], item.prompt]);
    }
    const received = this.received(sessionId);
    const requests = new Map(received.filter((item) => item.kind === "request").map((item) => [item.fromId, item.at]));
    for (const [senderId, requestedAt] of requests) {
      const replies = this.received(senderId).filter((item) => item.fromId === sessionId && item.at >= requestedAt);
      if (replies.some((item) => item.kind === "result")) continue;
      if (type !== "agent.cancelled") {
        if (this.host.unfinished(sessionId) || unread.some((item) => type === "agent.completed" && item.communication.fromId === senderId)) continue;
        // It asked the sender something back and waits for that answer first.
        const question = replies.filter((item) => item.kind === "request").at(-1);
        if (question && !received.some((item) => item.fromId === senderId && item.at > question.at)) continue;
      }
      if (!this.host.sessions.get(senderId)) continue;
      void Promise.resolve().then(() => this.send(sessionId, senderId, outcome.slice(0, MESSAGE_CHARS), "result"))
        .catch((error) => log.warn("peer result not delivered", { sessionId, senderId, err: String(error) }));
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
      parameters: Type.Object({
        sessionId: Type.String({ minLength: 1, maxLength: 128 }), message: Type.String({ minLength: 1, maxLength: MESSAGE_CHARS }),
        kind: Type.Union([Type.Literal("request"), Type.Literal("result"), Type.Literal("info")], { description: 'request: the other conversation must do or answer something; its outcome always comes back to you. result: the final outcome, success or failure, of what it asked you. info: anything else, including progress.' }),
      }),
      executionMode: "sequential",
      execute: async (_toolCallId, params) => {
        const input = params as { sessionId: string; message: string; kind: Kind };
        const { delivery, title } = await this.send(sessionId, input.sessionId, input.message, input.kind);
        const status = delivery === "live" ? "Delivered; the conversation is running and reads it at its next step."
          : delivery === "woke" ? "Delivered; the conversation was idle and started a turn to handle it."
            : "Queued; the conversation is starting or compacting and receives it in a moment.";
        return { content: [{ type: "text" as const, text: input.kind === "request" ? `${status} Its outcome will arrive in this conversation; do not wait or poll for it.` : status }], details: { sessionId: input.sessionId, title, delivery } };
      },
    }];
  }
}
