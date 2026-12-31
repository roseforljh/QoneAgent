import { create } from "zustand";
import type { SessionInfo, WorkspaceInfo } from "@qone/protocol";
import { useStore } from "../store";
import { sessionActivityAt } from "./session-recency";
import { sessionById } from "./store-indexes";

export const SESSION_IDLE_FILTERS = ["all", "idle7", "idle30"] as const;
export type SessionIdleFilter = (typeof SESSION_IDLE_FILTERS)[number];
export type SessionSort = "alphabetical" | "updated" | "size";
/** Chats without an imported project; the built-in chats workspace belongs here too. */
export const CHATS_GROUP = "chats";

export interface SessionGroup { id: string; name?: string; path?: string; updatedAt: number; bytes: number; sessions: SessionInfo[] }

const DAY = 86_400_000;
const IDLE_DAYS: Record<SessionIdleFilter, number> = { all: 0, idle7: 7, idle30: 30 };

/** Projects and the chats inside them follow the same column, so the top row is always the one to look at first. */
export function groupManagedSessions(input: {
  sessions: readonly SessionInfo[]; workspaces: readonly WorkspaceInfo[]; sizes: Readonly<Record<string, number>>;
  query: string; idle: SessionIdleFilter; sort: SessionSort; reverse?: boolean; now: number;
}): SessionGroup[] {
  const projects = new Map(input.workspaces.filter((workspace) => workspace.kind !== "chats").map((workspace) => [workspace.id, workspace]));
  const query = input.query.trim().normalize("NFC").toLowerCase();
  const newest = input.now - IDLE_DAYS[input.idle] * DAY;
  const groups = new Map<string, SessionGroup>();
  for (const session of input.sessions) {
    const at = sessionActivityAt(session);
    if (input.idle !== "all" && at >= newest) continue;
    const project = session.workspaceId ? projects.get(session.workspaceId) : undefined;
    if (query && ![session.title, project?.name ?? ""].some((text) => text.normalize("NFC").toLowerCase().includes(query))) continue;
    const id = project?.id ?? CHATS_GROUP;
    let group = groups.get(id);
    if (!group) groups.set(id, group = { id, name: project?.name, path: project?.path, updatedAt: 0, bytes: 0, sessions: [] });
    group.sessions.push(session);
    group.updatedAt = Math.max(group.updatedAt, at);
    group.bytes += input.sizes[session.id] ?? 0;
  }
  type Row = { name: string; at: number; bytes: number };
  const direction = input.reverse ? -1 : 1;
  const order = (a: Row, b: Row) => direction * (
    input.sort === "alphabetical" ? a.name.localeCompare(b.name) : input.sort === "size" ? b.bytes - a.bytes : b.at - a.at);
  const chat = (session: SessionInfo): Row => ({ name: session.title, at: sessionActivityAt(session), bytes: input.sizes[session.id] ?? 0 });
  const whole = (group: SessionGroup): Row => ({ name: group.name ?? "", at: group.updatedAt, bytes: group.bytes });
  for (const group of groups.values()) group.sessions.sort((a, b) => order(chat(a), chat(b)));
  return [...groups.values()].sort((a, b) => order(whole(a), whole(b)));
}

/** One deletion at a time across the app: it keeps going when the settings page closes. */
export const useSessionDeletion = create<{ pending: string[]; total: number; failed: number }>(() => ({ pending: [], total: 0, failed: 0 }));

const DELETE_TIMEOUT_MS = 20_000;

/** Resolves once the runtime reported the chat gone; a running chat is stopped first, which takes a moment. */
function gone(id: string): Promise<boolean> {
  return new Promise((resolve) => {
    const isGone = () => !sessionById(useStore.getState().sessions, id);
    if (isGone()) return resolve(true);
    const finish = (done: boolean) => { clearTimeout(timer); unsubscribe(); resolve(done); };
    const unsubscribe = useStore.subscribe(() => { if (isGone()) finish(true); });
    const timer = setTimeout(() => finish(false), DELETE_TIMEOUT_MS);
  });
}

export async function deleteSessions(ids: readonly string[]): Promise<void> {
  if (useSessionDeletion.getState().pending.length || !ids.length) return;
  const { currentSessionId } = useStore.getState();
  // The open chat goes last, so the window switches once, to a chat that stays.
  const order = [...ids].sort((a, b) => Number(a === currentSessionId) - Number(b === currentSessionId));
  useSessionDeletion.setState({ pending: order, total: order.length, failed: 0 });
  let failed = 0;
  try {
    for (const id of order) {
      const sent = await useStore.getState().send({ type: "session.delete", requestId: crypto.randomUUID(), sessionId: id });
      if (!sent) { failed += useSessionDeletion.getState().pending.length; break; }
      if (!await gone(id)) failed++;
      useSessionDeletion.setState((state) => ({ pending: state.pending.filter((item) => item !== id) }));
    }
  } finally {
    useSessionDeletion.setState({ pending: [], failed });
  }
}
