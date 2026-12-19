import { PinIcon, PinOffIcon } from "lucide-react";
import type { FC, ReactNode } from "react";
import targetIcon from "../../assets/codex-icons/target-light-16.svg";
import { useLocale } from "../../localization";
import { CodexIcon } from "../ui/CodexIcon";

const actionClass = "q-sidebar-session-pin-action text-muted-foreground hover:text-foreground grid size-6 shrink-0 place-items-center rounded-md focus-visible:outline-2 focus-visible:outline-ring";

const SidebarSessionAction: FC<{ label: string; onClick: () => void; children: ReactNode }> = ({ label, onClick, children }) => (
  <button
    type="button"
    className={actionClass}
    aria-label={label}
    title={label}
    onPointerDown={(event) => event.stopPropagation()}
    onClick={(event) => { event.stopPropagation(); onClick(); }}
  >
    {children}
  </button>
);

export const SidebarSessionPinAction: FC<{ pinned: boolean; onToggle: () => void }> = ({ pinned, onToggle }) => {
  const { t } = useLocale();
  return <SidebarSessionAction label={t(pinned ? "sidebar.unpin" : "sidebar.pin")} onClick={onToggle}>
    {pinned ? <PinOffIcon className="size-3.5" /> : <PinIcon className="size-3.5" />}
  </SidebarSessionAction>;
};

/** `onLocate` replaces the pin action in lists that repeat a chat outside its project (Recent). */
export const SidebarSessionActions: FC<{ pinned: boolean; onTogglePinned: () => void; onLocate?: () => void; status?: ReactNode; children: ReactNode }> = ({ pinned, onTogglePinned, onLocate, status, children }) => {
  const { t } = useLocale();
  return <div className="q-sidebar-session-rail">
    {(status || pinned) && <span className="q-sidebar-session-status text-muted-foreground">
      {status ?? <PinIcon className="size-3" />}
    </span>}
    <div className="q-sidebar-session-actions">
      {onLocate
        ? <SidebarSessionAction label={t("sidebar.locateSession")} onClick={onLocate}><CodexIcon src={targetIcon} className="size-3.5" /></SidebarSessionAction>
        : <SidebarSessionPinAction pinned={pinned} onToggle={onTogglePinned} />}
      {children}
    </div>
  </div>;
};
