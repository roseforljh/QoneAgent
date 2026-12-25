import { useState } from "react";
import { LoaderCircle } from "lucide-react";
import type { ServerInfo } from "@qone/protocol";
import { useLocale } from "../../../localization";
import { useServerStore, type sendServerCommand } from "../../../lib/server-state";
import { NestedDialog } from "../nested-dialog";

type Mode = "normal" | "direct";

/** The user picks how to delete: revoke Qone's key over SSH first, or only clean up locally. */
export function ServerDeleteDialog({ server, run, onCancel, onDeleted }: {
  server: ServerInfo; run: (command: Parameters<typeof sendServerCommand>[0]) => Promise<boolean>; onCancel: () => void; onDeleted: () => void;
}) {
  const { t } = useLocale();
  const error = useServerStore((state) => state.error);
  const [mode, setMode] = useState<Mode>();
  const [failed, setFailed] = useState(false);
  // Other sign-ins leave nothing on the server, so there is only one way to delete them.
  const dedicated = server.auth.kind === "key" && server.auth.dedicated;
  const remove = async (next: Mode) => {
    setMode(next);
    setFailed(false);
    if (await run({ type: "servers.delete", id: server.id, force: next === "direct" })) return onDeleted();
    setFailed(true);
    // A direct delete started meanwhile keeps its own progress.
    setMode((current) => current === next ? undefined : current);
  };
  const button = (value: Mode, label: string, tone: string, disabled: boolean) => (
    <button type="button" className={`servers-button ${tone}`} disabled={disabled} onClick={() => void remove(value)}>
      {mode === value && <LoaderCircle className="animate-spin" size={14} />}{label}
    </button>
  );

  return (
    <NestedDialog open focusContent onOpenChange={(open) => { if (!open && !mode) onCancel(); }} title={t("servers.deleteTitle", { name: server.name })}
      footer={<>
        <button type="button" className="servers-button" disabled={Boolean(mode)} onClick={onCancel}>{t("common.cancel")}</button>
        {/* Stays available while the normal delete waits for a server that never answers. */}
        {button("direct", t(dedicated ? "servers.deleteDirect" : "common.delete"), "is-danger", mode === "direct")}
        {dedicated && button("normal", t("servers.deleteNormal"), "is-primary", Boolean(mode))}
      </>}>
      {dedicated ? <>
        <p className="servers-hint"><strong>{t("servers.deleteNormal")}</strong> · {t("servers.deleteNormalHint")}</p>
        <p className="servers-hint"><strong>{t("servers.deleteDirect")}</strong> · {t("servers.deleteDirectHint")}</p>
      </> : <p className="servers-hint">{t("servers.deleteLocalHint")}</p>}
      {mode && <div role="status"><ol className="servers-steps"><li className="is-active"><LoaderCircle className="animate-spin" size={13} />{t(mode === "normal" ? "servers.deletingNormal" : "servers.deletingDirect")}</li></ol></div>}
      {failed && !mode && error && <p className="servers-error" role="alert">{error}</p>}
    </NestedDialog>
  );
}
