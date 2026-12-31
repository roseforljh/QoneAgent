import { DropdownMenu } from "radix-ui";
import { LoaderCircle } from "lucide-react";
import { memo, useDeferredValue, useEffect, useId, useMemo, useState } from "react";
import type { SessionInfo } from "@qone/protocol";
import { useStore } from "../../store";
import { useLocale } from "../../localization";
import { confirmAction } from "../../lib/confirm-action";
import { cn } from "../../lib/utils";
import {
  CHATS_GROUP, deleteSessions, groupManagedSessions, SESSION_IDLE_FILTERS, useSessionDeletion,
  type SessionGroup, type SessionIdleFilter, type SessionSort,
} from "../../lib/session-management";
import { sessionActivityAt } from "../../lib/session-recency";
import { useSidebarPreferences } from "../../lib/sidebar-preferences";
import { useSidebarRows } from "../../lib/sidebar-rows";
import { isSidebarSessionRunning } from "../../lib/sidebar-sessions";
import { formatBytes, loadStorage, useStorageState } from "../../lib/storage-state";
import { MeasuredCollapse } from "../assistant-ui/elements/measured-collapse";
import { MorphingSpinner } from "../assistant-ui/morphing-spinner";
import { CodexIcon } from "../ui/CodexIcon";
import { SectionHeader, SettingsPageHeader } from "./settings-chrome";
import chatIcon from "../../assets/codex-icons/chat-bubble-light-16.svg";
import checkIcon from "../../assets/codex-icons/checkmark-md-light-16.svg";
import chevronIcon from "../../assets/codex-icons/chevron-right-md-light-16.svg";
import clockIcon from "../../assets/codex-icons/clock-light-16.svg";
import folderIcon from "../../assets/codex-icons/folder-light-16.svg";
import folderOpenIcon from "../../assets/codex-icons/folder-open-light-16.svg";
import pinIcon from "../../assets/codex-icons/pin-light-16.svg";
import searchIcon from "../../assets/codex-icons/magnifying-glass-md-light-16.svg";
import sortIcon from "../../assets/codex-icons/chevron-down-sm-light-16.svg";
import trashIcon from "../../assets/codex-icons/trash-light-16.svg";
import "../assistant-ui/sidebar-menu.css";
import "./sessions-section.css";

/** Chats of an opened project shown before "show all". */
const GROUP_PREVIEW = 10;

function shortDate(at: number, now: number, locale: string, today: string): string {
  const date = new Date(at), current = new Date(now);
  const time = date.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" });
  if (date.toDateString() === current.toDateString()) return `${today} ${time}`;
  return date.getFullYear() === current.getFullYear()
    ? `${date.toLocaleDateString(locale, { month: "short", day: "numeric" })} ${time}`
    : date.toLocaleDateString(locale, { year: "numeric", month: "short", day: "numeric" });
}

function IdleFilter({ value, onChange }: { value: SessionIdleFilter; onChange: (value: SessionIdleFilter) => void }) {
  const { t } = useLocale();
  return <DropdownMenu.Root>
    <DropdownMenu.Trigger asChild>
      <button type="button" className={cn("sessions-filter", value !== "all" && "is-active")} aria-label={t("sessions.idle")}>
        <CodexIcon src={clockIcon} className="size-4 shrink-0" />
        <span>{t(`sessions.idle.${value}`)}</span>
        <CodexIcon src={sortIcon} className="size-4 shrink-0" />
      </button>
    </DropdownMenu.Trigger>
    <DropdownMenu.Portal>
      <DropdownMenu.Content className="q-sidebar-menu sessions-menu" side="bottom" align="end" sideOffset={6} collisionPadding={8}>
        <DropdownMenu.RadioGroup value={value} onValueChange={(next) => onChange(next as SessionIdleFilter)} aria-label={t("sessions.idle")}>
          {SESSION_IDLE_FILTERS.map((item) => <DropdownMenu.RadioItem key={item} value={item} className="q-sidebar-menu-item sessions-menu-item">
            <span>{t(`sessions.idle.${item}`)}</span>
            <DropdownMenu.ItemIndicator><CodexIcon src={checkIcon} className="size-4" /></DropdownMenu.ItemIndicator>
          </DropdownMenu.RadioItem>)}
        </DropdownMenu.RadioGroup>
      </DropdownMenu.Content>
    </DropdownMenu.Portal>
  </DropdownMenu.Root>;
}

const SessionRow = memo(function SessionRow({ session, bytes, now, deleting, locked, onOpen }: {
  session: SessionInfo; bytes?: number; now: number; deleting: boolean; locked: boolean; onOpen: (id: string) => void;
}) {
  const { t, locale } = useLocale();
  const running = useSidebarRows((state) => isSidebarSessionRunning(state, session.id));
  const pinned = useSidebarPreferences((state) => state.priorityIds.includes(session.id));
  const title = session.title || t("sidebar.newChat");
  const remove = async () => {
    if (await confirmAction({ message: t("session.deleteConfirm", { title }), destructive: true })) void deleteSessions([session.id]);
  };
  return <li className={cn("sessions-line sessions-row", deleting && "is-deleting")}>
    <button type="button" className="sessions-name" title={title} disabled={deleting} onClick={() => onOpen(session.id)}>
      <span className="truncate">{title}</span>
      {pinned && <CodexIcon src={pinIcon} className="size-3.5 shrink-0" aria-label={t("sessions.pinned")} />}
      {running && <MorphingSpinner className="size-3.5 shrink-0" label={t("sessions.running")} />}
    </button>
    <span className="sessions-cell">{shortDate(sessionActivityAt(session), now, locale, t("sidebar.today"))}</span>
    <span className="sessions-cell">{bytes ? formatBytes(bytes) : "–"}</span>
    <button type="button" className="sessions-remove" disabled={locked} aria-label={t("sessions.delete", { title })} title={t("sessions.delete", { title })} onClick={() => void remove()}>
      {deleting ? <LoaderCircle className="size-4 animate-spin" aria-label={t("sessions.deletingOne")} /> : <CodexIcon src={trashIcon} className="size-4" />}
    </button>
  </li>;
});

function ProjectGroup({ group, open, sizes, now, pending, onToggle, onRemove, onOpen }: {
  group: SessionGroup; open: boolean; sizes: Readonly<Record<string, number>>; now: number; pending: readonly string[];
  onToggle: () => void; onRemove: (group: SessionGroup) => void; onOpen: (id: string) => void;
}) {
  const { t, locale } = useLocale();
  const [all, setAll] = useState(false);
  const panel = useId();
  const count = group.sessions.length;
  const name = group.name ?? t("sessions.chats");
  const removeLabel = t("sessions.deleteGroup", { name, count });
  return <section className={cn("sessions-group", open && "is-open")}>
    <div className="sessions-line sessions-group-line">
      <button type="button" className="sessions-name" aria-expanded={open} aria-controls={panel} title={group.path} onClick={onToggle}>
        <CodexIcon src={chevronIcon} className="sessions-chevron size-4 shrink-0" />
        <CodexIcon src={group.id === CHATS_GROUP ? chatIcon : open ? folderOpenIcon : folderIcon} className="size-4 shrink-0" />
        <span className="truncate">{name}</span>
        <span className="sessions-count">{count}</span>
      </button>
      <span className="sessions-cell">{shortDate(group.updatedAt, now, locale, t("sidebar.today"))}</span>
      <span className="sessions-cell">{group.bytes ? formatBytes(group.bytes) : "–"}</span>
      <button type="button" className="sessions-remove" disabled={pending.length > 0} aria-label={removeLabel} title={removeLabel} onClick={() => onRemove(group)}>
        <CodexIcon src={trashIcon} className="size-4" />
      </button>
    </div>
    <MeasuredCollapse id={panel} open={open} unmountOnClose>
      <ul className="sessions-rows">
        {(all ? group.sessions : group.sessions.slice(0, GROUP_PREVIEW)).map((session) => <SessionRow key={session.id} session={session} bytes={sizes[session.id]} now={now}
          deleting={pending.includes(session.id)} locked={pending.length > 0} onOpen={onOpen} />)}
        {count > GROUP_PREVIEW && <li><button type="button" className="sessions-more" aria-expanded={all} onClick={() => setAll(!all)}>
          {all ? t("sidebar.collapseChats") : t("sessions.showAll", { count })}
        </button></li>}
      </ul>
    </MeasuredCollapse>
  </section>;
}

export function SessionsSection({ onClose }: { onClose: () => void }) {
  const { t } = useLocale();
  const sessions = useStore((state) => state.sessions);
  const workspaces = useStore((state) => state.workspaces);
  const connected = useStore((state) => state.connected);
  const sizes = useStorageState((state) => state.sessions);
  const { pending, total, failed } = useSessionDeletion();
  const [query, setQuery] = useState("");
  const search = useDeferredValue(query);
  const [idle, setIdle] = useState<SessionIdleFilter>("all");
  const [sort, setSort] = useState<{ by: SessionSort; reverse: boolean }>({ by: "updated", reverse: false });
  const [toggled, setToggled] = useState<ReadonlySet<string>>(() => new Set());
  const [now] = useState(Date.now);
  useEffect(() => { if (connected) loadStorage(useStore.getState().send); }, [connected]);
  const groups = useMemo(() => groupManagedSessions({ sessions, workspaces, sizes, query: search, idle, sort: sort.by, reverse: sort.reverse, now }),
    [sessions, workspaces, sizes, search, idle, sort, now]);
  const shown = groups.reduce((count, group) => count + group.sessions.length, 0);
  const bytes = useMemo(() => sessions.reduce((sum, session) => sum + (sizes[session.id] ?? 0), 0), [sessions, sizes]);
  const filtered = Boolean(search.trim() || idle !== "all");
  const deleting = pending.length > 0;
  // Projects start closed; results of a search or filter start open. Each view remembers its own toggles.
  const startsOpen = filtered || groups.length === 1;
  const toggleKey = (id: string) => `${startsOpen}:${id}`;
  const toggle = (id: string) => setToggled((current) => {
    const next = new Set(current);
    if (!next.delete(toggleKey(id))) next.add(toggleKey(id));
    return next;
  });

  const open = (id: string) => { useStore.getState().selectSession(id); onClose(); };
  /** Running and pinned chats are only deleted one by one, on purpose. */
  const removeAll = async (list: readonly SessionInfo[]) => {
    const pinned = new Set(useSidebarPreferences.getState().priorityIds);
    const ids = list.filter((session) => !pinned.has(session.id) && !isSidebarSessionRunning(useSidebarRows.getState(), session.id)).map((session) => session.id);
    const skipped = list.length - ids.length;
    if (await confirmAction({
      title: t("sessions.confirmTitle", { count: ids.length }),
      message: [t("sessions.confirmBody"), skipped ? t("sessions.confirmSkipped", { count: skipped }) : ""].filter(Boolean).join(" "),
      confirmLabel: t("sessions.deleteCount", { count: ids.length }), destructive: true,
    })) void deleteSessions(ids);
  };
  const column = (by: SessionSort) => <button type="button" className={cn("sessions-column", sort.by === by && "is-active")} aria-pressed={sort.by === by}
    onClick={() => setSort({ by, reverse: sort.by === by && !sort.reverse })}>
    {t(`sessions.sort.${by}`)}
    <CodexIcon src={sortIcon} className={cn("size-4", (by === "alphabetical") !== sort.reverse && "rotate-180")} />
  </button>;

  return <>
    <SettingsPageHeader>
      <div className="sessions-heading">
        <SectionHeader eyebrow={t("sessions.eyebrow")} title={t("nav.sessions")}>
          {bytes ? t("sessions.summarySize", { count: sessions.length, size: formatBytes(bytes) }) : t("sessions.summary", { count: sessions.length })}
        </SectionHeader>
        {(deleting || filtered && shown > 0) && <button type="button" className="settings-danger-action" disabled={deleting} onClick={() => void removeAll(groups.flatMap((group) => group.sessions))}>
          {deleting ? <LoaderCircle className="size-3.5 animate-spin" /> : <CodexIcon src={trashIcon} className="size-3.5" />}
          {deleting ? t("sessions.deleting", { done: total - pending.length, total }) : t("sessions.deleteFound", { count: shown })}
        </button>}
      </div>
      <div className="sessions-toolbar">
        <label className="sessions-search">
          <CodexIcon src={searchIcon} className="size-4 shrink-0" />
          <input type="search" value={query} placeholder={t("sessions.search")} aria-label={t("sessions.search")} autoComplete="off"
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              // The first Escape clears the field; the next one closes the settings.
              if (event.key !== "Escape" || !query) return;
              event.preventDefault();
              setQuery("");
            }} />
        </label>
        <IdleFilter value={idle} onChange={setIdle} />
      </div>
      {shown > 0 && <div className="sessions-line sessions-columns">{column("alphabetical")}{column("updated")}{column("size")}</div>}
    </SettingsPageHeader>
    {failed > 0 && <p className="sessions-failed" role="alert">{t("sessions.failed", { count: failed })}</p>}
    {shown ? <div className="sessions-table">{groups.map((group) => <ProjectGroup key={group.id} group={group} open={startsOpen !== toggled.has(toggleKey(group.id))}
      sizes={sizes} now={now} pending={pending} onToggle={() => toggle(group.id)} onRemove={(item) => void removeAll(item.sessions)} onOpen={open} />)}</div>
      : <p className="sessions-empty">{t(sessions.length ? "sessions.noMatches" : "sessions.empty")}</p>}
  </>;
}
