import { useConversationStore } from "../../lib/conversation-context";
import { useServerStore } from "../../lib/server-state";
import { useLocale } from "../../localization";
import { CodexServerIcon, CodexXmarkIcon } from "../ui/CodexIcon";
import { ServerPickerDialog } from "./server-picker-dialog";
import "./composer-tools.css";

const EMPTY_SERVER_IDS: readonly string[] = [];

export function ComposerServers({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const { t } = useLocale();
  const servers = useServerStore(state => state.servers);
  const ids = useConversationStore(state => (state.currentSessionId ? state.runOptionsBySession[state.currentSessionId] : state.draftRunOptions)?.serverIds ?? EMPTY_SERVER_IDS);
  const setServerIds = useConversationStore(state => state.setServerIds);
  const clearLabel = t("composer.removeServer", { name: t("servers.title") });
  const serverNames = servers.filter(server => ids.includes(server.id)).map(server => server.name).join("、");
  return <>
    {ids.length > 0 && <span className="q-composer-mode-pill q-composer-servers min-w-0 max-w-full overflow-hidden rounded-full">
      <button
        type="button"
        onClick={() => setServerIds([])}
        className="q-composer-mode-pill-icon q-composer-servers-clear"
        title={clearLabel}
        aria-label={clearLabel}
      >
        <CodexServerIcon className="q-composer-mode-pill-glyph size-3.5" />
        <CodexXmarkIcon className="q-composer-mode-pill-close size-3.5" />
      </button>
      <button
        type="button"
        onClick={() => onOpenChange(true)}
        className="q-composer-servers-trigger"
        title={serverNames || t("servers.title")}
      >
        <span className="q-composer-mode-pill-label">{t("servers.title")}</span>
        {ids.length > 1 && <span className="q-composer-servers-count">{ids.length}</span>}
      </button>
    </span>}
    <ServerPickerDialog open={open} onOpenChange={onOpenChange} title={t("servers.title")} description={t("composer.toolServersDescription")}
      ids={ids} onChange={setServerIds} />
  </>;
}
