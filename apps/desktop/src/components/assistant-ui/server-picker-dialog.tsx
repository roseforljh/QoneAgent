import { useEffect, useState } from "react";
import { Check, ChevronRight, Search } from "lucide-react";
import type { ServerInfo } from "@qone/protocol";
import { useServerStore } from "../../lib/server-state";
import { cn } from "../../lib/utils";
import { useLocale } from "../../localization";
import { NestedDialog } from "../settings/nested-dialog";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "../ui/collapsible";
import "../settings/servers/servers.css";
import "./server-picker-dialog.css";

const COLLAPSED_KEY = "qone-server-picker-collapsed";
const loadCollapsed = (): string[] => { try { return JSON.parse(window.localStorage.getItem(COLLAPSED_KEY) ?? "[]") as string[]; } catch { return []; } };

export function ServerPickerDialog({ open, onOpenChange, title, description, ids, onChange, onSave }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: string;
  ids: readonly string[];
  onChange: (ids: string[]) => void;
  onSave?: () => void;
}) {
  const { t } = useLocale();
  const servers = useServerStore(state => state.servers);
  const groups = useServerStore(state => state.groups);
  const loaded = useServerStore(state => state.loaded);
  const [search, setSearch] = useState("");
  const [collapsed, setCollapsed] = useState(loadCollapsed);
  useEffect(() => { try { window.localStorage.setItem(COLLAPSED_KEY, JSON.stringify(collapsed)); } catch { /* Storage unavailable. */ } }, [collapsed]);
  const set = (list: ServerInfo[], on: boolean) => {
    const next = new Set(ids);
    for (const server of list) if (on) next.add(server.id); else next.delete(server.id);
    onChange([...next]);
  };
  const query = search.trim().toLowerCase();
  const visible = servers.filter(server => `${server.name} ${server.host} ${server.username} ${server.system ?? ""}`.toLowerCase().includes(query));
  const sections = [
    ...groups.map(group => ({ id: group.id, name: group.name, servers: visible.filter(server => server.groupId === group.id) })),
    { id: "", name: t("servers.ungrouped"), servers: visible.filter(server => !server.groupId || !groups.some(group => group.id === server.groupId)) },
  ].filter(section => section.servers.length);
  const labeled = sections.length > 1 || sections[0]?.id !== "";
  return (
    <NestedDialog open={open} onOpenChange={onOpenChange} title={title} description={description} className="server-picker"
      footer={<>
        <span className="server-picker-summary">{ids.length > 0 && t("composer.serversSelected", { count: ids.length })}</span>
        <button type="button" className="servers-button is-primary" disabled={Boolean(onSave) && !loaded}
          onClick={() => { onSave?.(); onOpenChange(false); }}>{t(onSave ? "common.save" : "composer.serversDone")}</button>
      </>}>
      <label className="server-picker-search">
        <Search size={15} />
        <input value={search} onChange={event => setSearch(event.target.value)} placeholder={t("composer.searchServers")} aria-label={t("composer.searchServers")} />
      </label>
      <div className="server-picker-list" role="group" aria-label={t("servers.title")}>
        {sections.map(section => {
          const picked = section.servers.filter(server => ids.includes(server.id)).length;
          const all = picked === section.servers.length;
          // A search shows every match; otherwise each group keeps the state the user left it in.
          const expanded = !labeled || Boolean(query) || !collapsed.includes(section.id);
          return <Collapsible key={section.id} open={expanded} className="server-picker-section"
            onOpenChange={next => setCollapsed(current => next ? current.filter(id => id !== section.id) : [...current, section.id])}>
            {labeled && <header>
              <CollapsibleTrigger className="server-picker-trigger" disabled={Boolean(query)}>
                <ChevronRight size={14} className="server-picker-chevron" />
                <h3>{section.name}</h3>
                <span className="server-folder-count">{picked ? `${picked}/${section.servers.length}` : section.servers.length}</span>
              </CollapsibleTrigger>
              <button type="button" className="server-picker-all" onClick={() => set(section.servers, !all)}>{t(all ? "common.deselectAll" : "common.selectAll")}</button>
            </header>}
            <CollapsibleContent className="server-picker-content">
            <div className="server-picker-grid">
              {section.servers.map(server => {
                const on = ids.includes(server.id);
                return <button key={server.id} type="button" role="checkbox" aria-checked={on} onClick={() => set([server], !on)} className={cn("server-pick", on && "is-selected")}>
                  <span className="server-pick-check">{on && <Check size={12} strokeWidth={3} />}</span>
                  <span className="server-pick-text">
                    <strong><span className={cn("servers-dot", `is-${server.status}`)} /><span className="min-w-0 truncate">{server.name}</span></strong>
                    <small className="is-mono">{server.username}@{server.host}{server.port !== 22 && `:${server.port}`}</small>
                    <small>{t(`servers.status.${server.status}`)}{server.system && ` · ${server.system}`}</small>
                  </span>
                </button>;
              })}
            </div>
            </CollapsibleContent>
          </Collapsible>;
        })}
        {!visible.length && <p className="server-picker-empty">{t("composer.noServers")}</p>}
        {!servers.length && <button type="button" className="servers-button" onClick={() => { onOpenChange(false); window.dispatchEvent(new Event("qone-open-settings")); }}>{t("accessibility.settings")}</button>}
      </div>
    </NestedDialog>
  );
}
