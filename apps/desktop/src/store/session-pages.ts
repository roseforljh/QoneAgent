import type { RuntimeEvent, SessionInfo } from "@qone/protocol";
import type { AgentState } from "../store";
import { sessionById } from "../lib/store-indexes";

type List = Extract<RuntimeEvent, { type: "session.list" }>;
type Cursor = NonNullable<List["page"]>["next"];

// Only one outstanding page. Publish at geometric intervals so rebuilding the
// sidebar indexes stays linear across a complete cold start, not once per IPC.
export function createSessionPager() {
  let requestId: string | undefined;
  let published = 0;
  const rows = new Map<string, SessionInfo>();
  const deleted = new Set<string>();
  function reset() {
    requestId = undefined;
    published = 0;
    rows.clear(); deleted.clear();
  }
  function fallback(state: AgentState) {
    reset();
    void state.send({ type: "session.list", requestId: crypto.randomUUID() });
  }
  function request(state: AgentState, before?: Cursor) {
    const id = requestId = crypto.randomUUID();
    const send = () => {
      if (id !== requestId) return;
      void state.send({ type: "session.list", requestId: id, pageSize: before ? 2048 : 128, before }).then(sent => {
        if (!sent && requestId === id) fallback(state);
      });
    };
    if (before) setTimeout(send, 0);
    else send();
  }
  function start(state: AgentState) {
    reset();
    if (state.runtimeCapabilities.includes("session.pages")) request(state);
    else fallback(state);
  }
  function observe(event: RuntimeEvent, state: AgentState) {
    if (!requestId) return false;
    if (event.type === "error" && event.requestId === requestId) {
      fallback(state);
      return true;
    }
    // Touch/rename can move a not-yet-read row ahead of the cursor.
    if (event.type === "session.updated" || event.type === "session.renamed" || event.type === "session.created" || event.type === "session.side-chat.created") {
      if (event.session.workspaceId && !deleted.has(event.session.id)) rows.set(event.session.id, event.session);
    } else if (event.type === "session.deleted") {
      deleted.add(event.sessionId);
      rows.delete(event.sessionId);
    }
    return false;
  }
  function accept(event: List, state: AgentState) {
    if (!event.page) {
      reset();
      return { sessions: event.sessions, sideChats: event.sideChats, partial: false, first: true };
    }
    if (event.page.requestId !== requestId) return;
    for (const row of [...event.sessions, ...(event.sideChats ?? [])]) {
      if (!deleted.has(row.id) && !rows.has(row.id)) rows.set(row.id, row);
    }
    const first = !published;
    const partial = Boolean(event.page.next);
    if (partial) {
      request(state, event.page.next);
      if (!first && rows.size < published * 2) return;
    }
    const sessions: SessionInfo[] = [], sideChats: SessionInfo[] = [];
    for (const row of rows.values()) {
      const previous = sessionById(state.sessions, row.id);
      if (row.sideChat) sideChats.push(row);
      else sessions.push(previous && previous.updatedAt > row.updatedAt ? previous : row);
    }
    if (partial) {
      // On reconnect retain the current selection, open side chats and drafts
      // until the last page can authoritatively prove that an ID is absent.
      for (const row of state.sessions) if (!rows.has(row.id) && !deleted.has(row.id)) sessions.push(row);
      for (const row of Object.values(state.sideChats)) if (!rows.has(row.id) && !deleted.has(row.id)) sideChats.push(row);
      published = Math.max(1, rows.size, sessions.length);
    } else reset();
    sessions.sort((a, b) => b.updatedAt - a.updatedAt);
    return { sessions, sideChats, partial, first };
  }
  return { start, reset, observe, accept };
}
