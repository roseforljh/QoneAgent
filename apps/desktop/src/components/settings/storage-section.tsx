import { LoaderCircle } from "lucide-react";
import { useEffect } from "react";
import { REMOVABLE_STORAGE_AREAS, STORAGE_AREAS, type RemovableStorageArea, type StorageAreaId } from "@qone/protocol";
import { useStore } from "../../store";
import { useLocale } from "../../localization";
import { confirmDestructiveAction } from "../../lib/confirm-action";
import { isDesktop } from "../../lib/desktop-bridge";
import { clearBrowserCache, formatBytes, loadStorage, removeStorage, useStorageState } from "../../lib/storage-state";
import { SectionHeader, SettingsPageHeader } from "./settings-chrome";
import "./sessions-section.css";

const MANAGED_IN = { history: "sessions", files: "sessions", models: "configuration", voice: "voice" } as const;
const isRemovable = (id: StorageAreaId): id is RemovableStorageArea => (REMOVABLE_STORAGE_AREAS as readonly string[]).includes(id);

export function StorageSection({ onOpenSection }: { onOpenSection: (id: (typeof MANAGED_IN)[keyof typeof MANAGED_IN]) => void }) {
  const { t } = useLocale();
  const connected = useStore((state) => state.connected);
  const { areas, busy } = useStorageState();
  useEffect(() => { if (connected) loadStorage(useStore.getState().send); }, [connected]);
  const remove = async (area: RemovableStorageArea) => {
    if (await confirmDestructiveAction(t(area === "backup" ? "storage.removeBackupConfirm" : "storage.removeLegacyConfirm"))) {
      removeStorage(area, useStore.getState().send);
    }
  };
  const action = (id: StorageAreaId) => {
    if (busy === id) return <LoaderCircle className="size-4 animate-spin" />;
    if (id === "browser") return <button type="button" className="settings-secondary-action" disabled={!areas?.browser} onClick={() => void clearBrowserCache()}>{t("storage.clear")}</button>;
    if (isRemovable(id)) return <button type="button" className="settings-secondary-action" onClick={() => void remove(id)}>{t("storage.remove")}</button>;
    const section = MANAGED_IN[id as keyof typeof MANAGED_IN];
    return <button type="button" className="settings-secondary-action" onClick={() => onOpenSection(section)}>{t("storage.manage")}</button>;
  };
  // One-time leftovers only appear while they exist.
  const visible = STORAGE_AREAS.filter((id) => isRemovable(id) ? Boolean(areas?.[id]) : id !== "browser" || isDesktop());
  const total = visible.reduce((sum, id) => sum + (areas?.[id] ?? 0), 0);
  return <>
    <SettingsPageHeader><SectionHeader eyebrow={t("storage.eyebrow")} title={t("nav.storage")}>{areas ? t("storage.summary", { size: formatBytes(total) }) : t("storage.description")}</SectionHeader></SettingsPageHeader>
    <ul className="storage-list">{visible.map((id) => <li key={id} className="storage-row">
        <div><strong>{t(`storage.${id}`)}</strong><small>{t(`storage.${id}Hint`)}</small></div>
        <span>{areas?.[id] === undefined ? "–" : formatBytes(areas[id]!)}</span>
        {action(id)}
      </li>)}</ul>
  </>;
}
