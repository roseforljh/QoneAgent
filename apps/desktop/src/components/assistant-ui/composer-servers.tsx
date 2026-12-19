import { useConversationStore } from "../../lib/conversation-context";
import { useServerStore } from "../../lib/server-state";
import { useLocale } from "../../localization";
import { CodexServerIcon, CodexXmarkIcon } from "../ui/CodexIcon";
import { ServerPickerDialog } from "./server-picker-dialog";
import "./composer-tools.css";

export function ComposerServers({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const { t } = useLocale();
  const servers = useServerStore(state => state.servers);
  const options = useConversationStore(state => state.currentSessionId ? state.runOptionsBySession[state.currentSessionId] : state.draftRunOptions);
  const setServerIds = useConversationStore(state => state.setServerIds);
  const ids = options?.serverIds ?? [];
  return <>
    {ids.length > 0 && <span className="q-composer-mode-pill q-composer-servers min-w-0 max-w-full overflow-hidden rounded-full">
      <button type="button" onClick={() => onOpenChange(true)} className="q-composer-servers-trigger" title={servers.filter(server => ids.includes(server.id)).map(server => server.name).join("、")}>
        <CodexServerIcon className="size-3.5 shrink-0" /><span className="q-composer-mode-pill-label">{t("servers.title")}</span>{ids.length > 1 && <span className="q-composer-servers-count">{ids.length}</span>}
      </button>
      <button type="button" onClick={() => setServerIds([])} className="q-composer-servers-clear" aria-label={t("composer.removeServer", { name: t("servers.title") })}><CodexXmarkIcon className="size-3" /></button>
    </span>}
    <ServerPickerDialog open={open} onOpenChange={onOpenChange} title={t("servers.title")} description={t("composer.toolServersDescription")}
      ids={ids} onChange={setServerIds} />
  </>;
}
