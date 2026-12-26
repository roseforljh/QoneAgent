import { Type } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { MessageRepo, PeerHistoryRepo, SessionRepo } from "@qone/database";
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
const REVIEW = `This is the outcome of what you asked for. The discussion stays open until both sides confirm, so check it against what you need and the actual files before you answer. If anything is wrong, missing, unclear or you disagree, call ${PEER_MESSAGE_TOOL} with that sessionId and kind "request", saying exactly what; repeat for as many rounds as it takes. Once you have no open issue, call it with kind "agree" and the agreed conclusion. Never agree only to finish. If a point keeps coming back without new facts, tell the user which decision is needed instead. Then tell the user the outcome and continue whatever was waiting for it.`;
/** What the receiving model does with each kind. "answer" and "aborted" are sent by the runtime for a turn that ended without a result. */
const GUIDANCE: Record<Kind, string> = {
  request: `The sender is waiting for the outcome. If you disagree, see a problem or need something from the sender, call ${PEER_MESSAGE_TOOL} with that sessionId and kind "request" to discuss it instead of going along. When the work is finished, or you cannot finish it, and you have no open issue yourself, call it with kind "result", and tell the user the outcome in your reply. An acknowledgement or progress note is not a result. The sender reviews the result and may come back with more.`,
  result: REVIEW,
  answer: REVIEW,
  agree: `The sender has no open issue. If you have none either, call ${PEER_MESSAGE_TOOL} with that sessionId and kind "agree" to close the discussion; otherwise call it with kind "request" and say what is still open.`,
  aborted: "The other conversation stopped before finishing, which closes this discussion. Tell the user what was not done and continue what you can without it. Do not ask that conversation again unless the user wants it.",
  info: `Take it into account and tell the user in your reply what it changes. Call ${PEER_MESSAGE_TOOL} with that sessionId only if the sender needs an answer, not to acknowledge or thank.`,
};

/** The receiver asked this back while still working on the sender's own request. */
const REPLY_GUIDANCE = `This answers what you asked. Continue the sender's request with it. If something is still open, call ${PEER_MESSAGE_TOOL} with that sessionId and kind "request"; when the work is finished, call it with kind "result".`;
const SETTLED_GUIDANCE = "Both sides have confirmed, so this discussion is closed. Do not reply.";

type Delivery = "live" | "woke" | "pending" | "noted";
/** `settled`: closes the discussion, so an idle conversation only gets the card and no turn. */
type Outgoing = { prompt: string; content: string; communication: AgentCommunicationInfo; sent: number; settled: boolean; settle: (delivery: Delivery | Error) => void };
/** A peer message as its receiver got it; `read` is Infinity until its model has it. */
type Received = { fromId: string; kind?: Kind; sent: number; read: number; legacy: boolean };

export interface PeerSessionHost {
  sessions: Pick<SessionRepo, "get" | "listNonExecution">;
  messages: Pick<MessageRepo, "add" | "displayPage" | "listMetaBySession">;
  history: Pick<PeerHistoryRepo, "lastRequest" | "peerIds" | "mentioning">;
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

/** Case and path separators differ between tools, shells and JSON escapes. */
const comparable = (text: string) => text.replace(/[\\/]+/g, "/").toLowerCase();

/** How often each tool call, or a message, names `needle`. Tool output does not count: a directory listing is not work on a file. */
function countUses(rows: readonly { content: string; parts: readonly AssistantMessagePart[] }[], needle: string): Record<string, number> {
  const uses: Record<string, number> = {};
  const count = (name: string, text: string) => { if (comparable(text).includes(needle)) uses[name] = (uses[name] ?? 0) + 1; };
  for (const { content, parts } of rows) {
    if (!parts.length) count("messages", content);
    for (const part of parts) {
      if (part.type === "tool-call") count(part.toolName, JSON.stringify(part.args) ?? "");
      else if (part.type === "text") count("messages", part.text);
    }
  }
  return uses;
}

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
  /** The unconfirmed message a conversation was already reminded of, by conversation and peer. */
  private readonly reminded = new Map<string, number>();
  /** Conversations each one sent a request to. */
  private readonly asked = new Map<string, Set<string>>();
  private clock = 0;

  constructor(private readonly host: PeerSessionHost) {}

  /** Strictly increasing, so "sent after reading" holds within one millisecond too. */
  private now(): number {
    return this.clock = Math.max(Date.now(), this.clock + 1);
  }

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

  private summary(session: ReturnType<PeerSessions["peers"]>[number]) {
    const request = this.host.history.lastRequest(session.id);
    const discussedWith = this.host.history.peerIds(session.id).flatMap((id) => this.host.sessions.get(id)?.title ?? []);
    return {
      sessionId: session.id, title: session.title, status: this.host.busy(session.id) ? "running" : "idle",
      lastActive: age(session.updatedAt), lastRequest: request === undefined ? undefined : clip(request, 200),
      ...(discussedWith.length ? { discussedWith } : {}),
    };
  }

  list(sessionId: string) {
    return this.peers(sessionId).slice(0, LIST_LIMIT).map((session) => this.summary(session));
  }

  /** Conversations that worked on a file or topic, most involved first, from their whole history. */
  async find(sessionId: string, about: string) {
    const segments = about.trim().replace(/^["'`]+|["'`]+$/g, "").split(/[\\/]+/).filter(Boolean);
    const name = segments.at(-1);
    if (!name) return [];
    // The same file is reached through different roots, so only its folder tells it from a namesake.
    const needles = [...new Set([segments.slice(-2).join("/"), name])].map(comparable);
    const found: { session: ReturnType<PeerSessions["peers"]>[number]; uses: Record<string, number>[] }[] = [];
    for (const session of this.peers(sessionId)) {
      const runId = this.host.activeRunId(session.id);
      const rows = [...this.host.history.mentioning(session.id, name).map((row) => ({ content: row.content, parts: parse<AssistantMessagePart[]>(row.parts) ?? [] })),
        { content: "", parts: runId ? this.host.liveParts(runId) ?? [] : [] }];
      found.push({ session, uses: needles.map((needle) => countUses(rows, needle)) });
      // Long histories take a while to scan; other conversations keep streaming in between.
      await new Promise((resolve) => setImmediate(resolve));
    }
    const total = (uses: Record<string, number>) => Object.values(uses).reduce((sum, count) => sum + count, 0);
    const level = needles.findIndex((_, index) => found.some((item) => total(item.uses[index]!) > 0));
    if (level < 0) return [];
    return found.map(({ session, uses }) => ({ session, uses: uses[level]! })).filter((item) => total(item.uses) > 0)
      .sort((a, b) => total(b.uses) - total(a.uses)).slice(0, LIST_LIMIT)
      .map(({ session, uses }) => ({ ...this.summary(session), uses }));
  }

  read(sessionId: string, targetId: string) {
    const target = this.peer(sessionId, targetId);
    const runId = this.host.activeRunId(targetId);
    const lines: string[] = [];
    for (const row of this.host.messages.displayPage(targetId, RECENT_ROWS).rows) {
      const communication = parse<AgentCommunicationInfo>(row.communication);
      if (row.role === "user") {
        if (!communication?.backgroundJobId) lines.push(communication ? `message ${communication.peerSent ? `to ${communication.toTitle}` : `from ${communication.fromTitle}`}: ${clip(row.content, TEXT_CHARS)}` : `user: ${clip(row.content, TEXT_CHARS)}`);
      } else if (row.role === "assistant") lines.push(...partLines(parse<AssistantMessagePart[]>(row.parts) ?? [], row.content));
    }
    if (runId) lines.push("now:", ...partLines(this.host.liveParts(runId) ?? [], ""));
    let activity = lines.join("\n");
    if (activity.length > READ_CHARS) activity = `…${activity.slice(-READ_CHARS)}`;
    return { sessionId: targetId, title: target.title, status: runId || this.host.busy(targetId) ? "running" : "idle", lastActive: age(target.updatedAt), activity };
  }

  send(sessionId: string, targetId: string, message: string, kind: Kind = "info"): Promise<{ delivery: Delivery; title: string; settled: boolean }> {
    const content = message.trim();
    if (!content) throw new Error("Message text is required");
    const target = this.peer(sessionId, targetId);
    const from = this.host.sessions.get(sessionId)!;
    const communication: AgentCommunicationInfo = { fromId: sessionId, fromTitle: from.title, toId: targetId, toTitle: target.title, peerSessionId: sessionId, peerKind: kind };
    if (kind === "request") this.asked.set(sessionId, (this.asked.get(sessionId) ?? new Set()).add(targetId));
    const settled = kind === "agree" && this.discussion(targetId, sessionId).confirmed;
    const replies = (kind === "result" || kind === "answer") && this.discussion(targetId, sessionId).request;
    const prompt = [
      SUBAGENT_AGENT_MESSAGE_MARKER,
      `Message (${kind}) from the conversation "${from.title}" (sessionId=${sessionId}) working in the same project:`,
      "",
      content,
      "",
      settled ? SETTLED_GUIDANCE : replies ? REPLY_GUIDANCE : GUIDANCE[kind],
    ].join("\n");
    return new Promise((resolve, reject) => {
      const queue = this.outbox.get(targetId) ?? [];
      queue.push({ prompt, content, communication, sent: this.now(), settled, settle: (delivery) => delivery instanceof Error ? reject(delivery) : resolve({ delivery, title: target.title, settled }) });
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
        if (!this.host.busy(targetId) && item.settled) {
          queue.shift();
          this.host.messages.add(targetId, "user", item.content, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, this.stamped(item));
          this.held.set(targetId, [...this.held.get(targetId) ?? [], item.prompt]);
          this.host.publish(targetId);
          item.settle("noted");
          continue;
        }
        if (!this.host.busy(targetId)) {
          const error = await this.host.wake(targetId, item.communication.fromId, item.prompt, item.content, this.stamped(item));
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

  private stamped(item: Outgoing): AgentCommunicationInfo {
    return { ...item.communication, peerAt: { sent: item.sent, read: this.now() } };
  }

  /** The card sits in the running reply where the model read the message. */
  private addCard(sessionId: string, runId: string, item: Outgoing) {
    this.host.messages.add(sessionId, "user", item.content, runId, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      { ...this.stamped(item), partIndex: compactionPartIndex(this.host.liveParts(runId) ?? []) });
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
  private received(sessionId: string): Received[] {
    const waiting = [...this.unread.get(sessionId) ?? [], ...this.outbox.get(sessionId) ?? []];
    return [...this.host.messages.listMetaBySession(sessionId).flatMap((row): Received[] => {
      const communication = parse<AgentCommunicationInfo>(row.communication);
      if (!communication?.peerSessionId) return [];
      const { sent, read } = communication.peerAt ?? { sent: row.createdAt, read: row.createdAt };
      return [{ fromId: communication.fromId, kind: communication.peerKind, sent, read, legacy: !communication.peerAt }];
    }), ...waiting.map((item) => ({ fromId: item.communication.fromId, kind: item.communication.peerKind, sent: item.sent, read: Infinity, legacy: false }))];
  }

  /** Where `sessionId` stands with `peerId`, from the messages both got. It is over once both sides confirmed everything the other said. */
  private discussion(sessionId: string, peerId: string) {
    const all = { theirs: this.received(sessionId).filter((item) => item.fromId === peerId), mine: this.received(peerId).filter((item) => item.fromId === sessionId) };
    // A side that was stopped or failed drops what it had said and read until then.
    const aborted = (items: Received[]) => items.filter((item) => item.kind === "aborted").at(-1)?.sent ?? 0;
    const [theirAbort, myAbort] = [aborted(all.theirs), aborted(all.mine)];
    const theirs = all.theirs.filter((item) => item.sent > theirAbort && item.read > myAbort);
    const mine = all.mine.filter((item) => item.sent > myAbort && item.read > theirAbort && item.kind !== "info");
    const last = mine.at(-1);
    const news = theirs.filter((item) => item.read > (last?.sent ?? 0));
    const claims = news.filter((item) => item.kind !== "info");
    const confirmed = (last?.kind === "result" || last?.kind === "agree") && claims.every((item) => item.kind === "agree");
    const request = theirs.filter((item) => item.kind === "request" && item.read !== Infinity).at(-1);
    const started = [...theirs, ...mine].some((item) => item.kind === "request");
    return {
      /** This side has nothing open; the peer's agreement then ends the discussion. */
      confirmed: confirmed && !mine.some((item) => item.read === Infinity && item.kind !== "agree"),
      /** The peer's request this side has not answered yet. */
      request: request && !mine.some((item) => item.kind !== "request" && item.sent > request.read) ? request : undefined,
      /** This side asked something back and has heard nothing since. */
      waiting: last?.kind === "request" && news.every((item) => item.read === Infinity),
      /** What the peer said last that this side has neither accepted nor disputed. */
      unconfirmed: started && !confirmed ? claims.filter((item) => !item.legacy && item.read !== Infinity).at(-1) : undefined,
    };
  }

  /** After the turn that is ending, another follows: a message it has not read, a verdict it still owes, or an answer that is being worked on. */
  expectsTurn(sessionId: string): boolean {
    if (this.undelivered(sessionId) || this.awaitsAnswer(sessionId)) return true;
    return [...new Set(this.received(sessionId).map((item) => item.fromId))].some((peerId) => {
      if (!this.host.sessions.get(peerId)) return false;
      const { request, unconfirmed } = this.discussion(sessionId, peerId);
      return !request && unconfirmed !== undefined && this.reminded.get(`${sessionId}:${peerId}`) !== unconfirmed.read;
    });
  }

  private undelivered(sessionId: string): boolean {
    return Boolean(this.unread.get(sessionId)?.length || this.outbox.get(sessionId)?.length);
  }

  /** The other side can itself be waiting for a third conversation. */
  private awaitsAnswer(sessionId: string, seen = new Set<string>()): boolean {
    seen.add(sessionId);
    return [...this.asked.get(sessionId) ?? []].some((peerId) => !seen.has(peerId) && Boolean(this.host.sessions.get(peerId)) && this.discussion(sessionId, peerId).waiting
      && (this.host.busy(peerId) || this.host.unfinished(peerId) || this.undelivered(peerId) || this.awaitsAnswer(peerId, seen)));
  }

  /** Nothing a peer sent or asked for is lost with the turn: unread messages are delivered again, requests get their outcome and outcomes get a verdict. */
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
    const cancelled = type === "agent.cancelled";
    const undecided: { peerId: string; title: string; read: number }[] = [];
    for (const peerId of new Set(this.received(sessionId).map((item) => item.fromId))) {
      const peer = this.host.sessions.get(peerId);
      if (!peer) continue;
      const { request, waiting, unconfirmed } = this.discussion(sessionId, peerId);
      // Another turn follows and decides: background work, a message about to be delivered again, or the peer's answer.
      const continues = this.host.unfinished(sessionId) || unread.some((item) => type === "agent.completed" && item.communication.fromId === peerId);
      if (request) {
        if (!cancelled && (continues || waiting)) continue;
        void Promise.resolve().then(() => this.forward(sessionId, peerId, outcome.slice(0, MESSAGE_CHARS), type === "agent.completed" ? "answer" : "aborted"))
          .catch((error) => log.warn("peer result not delivered", { sessionId, peerId, err: String(error) }));
      } else if (unconfirmed && this.reminded.get(`${sessionId}:${peerId}`) !== unconfirmed.read) {
        // Stopping the turn is the user's decision not to go on.
        if (cancelled) this.reminded.set(`${sessionId}:${peerId}`, unconfirmed.read);
        else if (type === "agent.completed" && !continues) undecided.push({ peerId, title: peer.title, read: unconfirmed.read });
      }
    }
    if (undecided.length) void this.remind(sessionId, undecided).catch((error) => log.warn("peer reminder failed", { sessionId, err: String(error) }));
  }

  /** Sent by the runtime, so no tool call shows it; the sender keeps a card its model never sees. */
  private async forward(sessionId: string, peerId: string, content: string, kind: Kind): Promise<void> {
    const { title } = await this.send(sessionId, peerId, content, kind);
    const from = this.host.sessions.get(sessionId);
    if (!from) return;
    this.host.messages.add(sessionId, "user", content, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      { fromId: sessionId, fromTitle: from.title, toId: peerId, toTitle: title, peerKind: kind, peerSent: true });
    this.host.publish(sessionId);
  }

  /** One turn to decide what the last one left open; a turn that starts first is checked again when it ends. */
  private async remind(sessionId: string, undecided: { peerId: string; title: string; read: number }[]): Promise<void> {
    if (this.host.busy(sessionId)) return;
    const prompt = [
      SUBAGENT_AGENT_MESSAGE_MARKER,
      "Your last turn ended without saying whether you accept what these conversations sent you:",
      ...undecided.map((item) => `- "${item.title}" (sessionId=${item.peerId})`),
      "",
      `For each, call ${PEER_MESSAGE_TOOL} with kind "request" if anything is still open, or kind "agree" if nothing is. If it needs the user's decision, tell the user which one instead. Do not repeat your last answer.`,
    ].join("\n");
    const error = await this.host.wake(sessionId, sessionId, prompt, runtimeText("peer.unconfirmed", { titles: undecided.map((item) => item.title).join("」「") }),
      { fromId: "qone", fromTitle: runtimeText("recovery.sender"), toId: sessionId, toTitle: this.host.sessions.get(sessionId)?.title ?? "" });
    if (error) throw new Error(error);
    for (const item of undecided) this.reminded.set(`${sessionId}:${item.peerId}`, item.read);
  }

  tools(sessionId: string): ToolDefinition[] {
    if (this.host.isSideConversation(sessionId) || !this.host.sessions.get(sessionId)?.workspaceId) return [];
    const json = (value: object) => ({ content: [{ type: "text" as const, text: JSON.stringify(value) }], details: value });
    return [{
      name: PEER_SESSIONS_TOOL,
      label: "Project conversations",
      description: "List the other conversations in this project (sessionId, title, running or idle, latest request), pass about to find the ones that worked on a file or topic, or pass sessionId to read what one is doing: its recent requests, replies and tool calls with the files and commands they touched. When the user refers to other conversations without naming them, work out which ones they mean before you message any: search about the file or topic, then go by uses, discussedWith and lastRequest. A title that sounds related is not evidence. Also check it when shared state changes unexpectedly (tests or builds fail in code you did not touch, files change under you, ports or locks are taken) before assuming the cause is yours.",
      parameters: Type.Object({ sessionId: Type.Optional(Type.String({ maxLength: 128, description: 'Omit or pass "" to list conversations. To read one, use its exact sessionId from the list.' })),
        about: Type.Optional(Type.String({ maxLength: 500, description: 'File path, file name or short exact phrase. Searches the whole history of every conversation and lists those that worked on it, most involved first; uses counts the messages and tool calls naming it. Omit or pass "" otherwise.' })),
      }),
      execute: async (_toolCallId, params) => {
        const input = params as { sessionId?: string; about?: string };
        const [targetId, about] = [input.sessionId?.trim(), input.about?.trim()];
        if (targetId) return json(this.read(sessionId, targetId));
        if (!about) return json({ sessions: this.list(sessionId) });
        const sessions = await this.find(sessionId, about);
        return json(sessions.length ? { about, sessions } : { about, note: "No other conversation mentions this. These are the most recent ones.", sessions: this.list(sessionId) });
      },
    }, {
      name: PEER_MESSAGE_TOOL,
      label: "Message conversation",
      description: "Send a message to another conversation in this project to coordinate, for example to tell it that its change breaks your tests and agree who fixes what. A running conversation reads it at its next step; an idle one starts a turn to handle it. Replies arrive in your conversation the same way, so keep working meanwhile. Be specific: files, errors, what you propose. A request opens a discussion that takes as many rounds as needed and ends only when both sides have confirmed they have no open issue. Do not send acknowledgements or thanks.",
      parameters: Type.Object({
        sessionId: Type.String({ minLength: 1, maxLength: 128 }), message: Type.String({ minLength: 1, maxLength: MESSAGE_CHARS }),
        kind: Type.Union([Type.Literal("request"), Type.Literal("result"), Type.Literal("agree"), Type.Literal("info")], { description: 'request: the other conversation must do or answer something, or you dispute or question what it sent; its outcome always comes back to you. result: the final outcome, success or failure, of what it asked you, when you have no open issue yourself. agree: you checked what it sent and have no open issue. info: anything else, including progress.' }),
      }),
      executionMode: "sequential",
      execute: async (_toolCallId, params) => {
        const input = params as { sessionId: string; message: string; kind: Kind };
        const { delivery, title, settled } = await this.send(sessionId, input.sessionId, input.message, input.kind);
        const status = delivery === "live" ? "Delivered; the conversation is running and reads it at its next step."
          : delivery === "woke" ? "Delivered; the conversation was idle and started a turn to handle it."
            : delivery === "noted" ? "Delivered."
              : "Queued; the conversation is starting or compacting and receives it in a moment.";
        const next = input.kind === "request" ? " Its outcome will arrive in this conversation; do not wait or poll for it."
          : settled ? " Both sides have confirmed; the discussion is closed. Tell the user the conclusion."
            : input.kind === "info" ? "" : " If the other side has an open issue it will arrive in this conversation; do not wait or poll for it.";
        return { content: [{ type: "text" as const, text: `${status}${next}` }], details: { sessionId: input.sessionId, title, delivery } };
      },
    }];
  }
}
