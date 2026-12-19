import { create } from "zustand";
import type { SessionInfo } from "@qone/protocol";
import { useStore } from "../store";
import { useSidebarPreferences } from "./sidebar-preferences";

export const DEFAULT_EXPANDED_SECTIONS = ["pinned", "recent", "projects", "chats"];
/** Lists mounted by this click may still react; later mounts must not jump back. */
export const LOCATE_FRESH_MS = 1500;
const HIGHLIGHT_MS = 1600;

type LocateTarget = { sessionId: string; workspaceId?: string; at: number };
export const useSidebarLocate = create<{ target?: LocateTarget }>(() => ({}));

export function freshLocateTarget(target: LocateTarget | undefined): target is LocateTarget {
  return Boolean(target && Date.now() - target.at < LOCATE_FRESH_MS);
}

/** Opens the section, project and history that hold the chat, then centers its home row. */
export function locateSidebarSession(session: SessionInfo) {
  const state = useStore.getState();
  const prefs = useSidebarPreferences.getState();
  const workspace = state.workspaces.find((item) => item.id === session.workspaceId);
  const pinnedChat = prefs.priorityIds.includes(session.id);
  const project = !pinnedChat && workspace?.kind !== "chats" ? workspace : undefined;
  const section = pinnedChat || (project && state.pinnedWorkspaceIds.includes(project.id)) ? "pinned" : project ? "projects" : "chats";
  prefs.setSectionExpanded(section, true, DEFAULT_EXPANDED_SECTIONS);
  if (project) prefs.setWorkspaceExpanded(project.id, true, state.currentWorkspaceId ? [state.currentWorkspaceId] : []);
  useSidebarLocate.setState({ target: { sessionId: session.id, workspaceId: project?.id, at: Date.now() } });
  revealRow(session.id);
}

/** Wait for expand animations to settle so the row lands centred, not where it was mid-animation. */
function revealRow(sessionId: string) {
  let frames = 0, lastTop = Number.NaN, stable = 0;
  const step = () => {
    const row = [...document.querySelectorAll<HTMLElement>(`[data-sidebar-session-id="${CSS.escape(sessionId)}"]`)]
      .find((item) => !item.closest('[data-sidebar-section="recent"]'));
    const top = row?.getBoundingClientRect().top;
    stable = top !== undefined && Math.abs(top - lastTop) < 0.5 ? stable + 1 : 0;
    lastTop = top ?? Number.NaN;
    if (row && (stable >= 3 || frames >= 90)) {
      const smooth = !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
      row.scrollIntoView({ block: "center", behavior: smooth ? "smooth" : "auto" });
      row.querySelector<HTMLElement>(".q-sidebar-session-trigger")?.focus({ preventScroll: true });
      row.removeAttribute("data-located");
      void row.offsetWidth;
      row.setAttribute("data-located", "");
      setTimeout(() => row.removeAttribute("data-located"), HIGHLIGHT_MS);
      return;
    }
    if (++frames < 120) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}
