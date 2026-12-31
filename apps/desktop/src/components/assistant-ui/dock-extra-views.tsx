import { mcpAvailable, mcpCredentialKeys } from "@qone/protocol";
import { localizeError } from "../../lib/error-localization";
"use client";

import { useEffect, useState } from "react";
import {
  ChevronRightIcon,
  LoaderCircleIcon,
  PlugIcon,
  Trash2Icon,
} from "lucide-react";
import { invoke } from "../../lib/desktop-bridge";
import { openPath } from "../../lib/desktop-bridge";
import { workspaceById } from "../../lib/store-indexes";
import { useStore, hasDesktopBridge } from "../../store";
import { confirmDestructiveAction } from "../../lib/confirm-action";
import { FadeScroll, mono } from "./elements/surfaces";
import { cn } from "../../lib/utils";
import { useLocale } from "../../localization";
import { resolveFileReferencePath } from "../../lib/workspace-file-navigation";
import { WorkspacePathContextMenu } from "./dock-context-menu";
import { SkillIcon } from "../skills/SkillIcon";

const rid = () => crypto.randomUUID();
// Same row model as assistant-ui's mcp-server-panel: collapsed to name +
// status dot, expands to transport, status and controls.
export function DockMcpView({ refreshNonce }: { refreshNonce: number }) {
  const { t } = useLocale();
  const send = useStore((s) => s.send);
  const servers = useStore((s) => s.mcpServers);
  const connectingIds = useStore((s) => s.mcpConnectingIds);
  const [openId, setOpenId] = useState<string>();

  useEffect(() => {
    send({ type: "mcp.list", requestId: rid() });
  }, [send, refreshNonce]);

  const connected = servers.filter(mcpAvailable).length;

  const reconnect = async (serverId: string) => {
    const server = servers.find((item) => item.id === serverId);
    if (!server) return;
    if (!await send({ type: "permission.set", requestId: rid(), subjectId: `mcp:${server.id}`, permission: "mcp.connect", decision: "allow" })) return;
    await send({ type: "mcp.connect", requestId: rid(), config: server });
  };

  const remove = async (serverId: string, name: string, tokenKey?: string) => {
    if (!await confirmDestructiveAction(t("mcp.deleteConfirm", { name }))) return;
    const key = tokenKey ?? `mcp.oauth:${serverId}`;
    const stillUsed = servers.some((item) => item.id !== serverId && mcpCredentialKeys(item).includes(key));
    if (hasDesktopBridge() && !stillUsed) await invoke("secret_delete", { key }).catch(() => undefined);
    send({ type: "mcp.delete", requestId: rid(), serverId });
    window.setTimeout(() => send({ type: "mcp.list", requestId: rid() }), 500);
  };

  if (!servers.length) return <p className="px-3 py-4 text-sm text-foreground/45">{t("mcp.noConnections")}</p>;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <p className={cn(mono, "shrink-0 px-3 py-2 text-xs text-foreground/45")}>
        {t("dock.mcpConnected", { connected, total: servers.length })}
      </p>
      <FadeScroll className="min-h-0 flex-1 py-1">
        {servers.map((server) => {
          const open = openId === server.id;
          const connecting = connectingIds.includes(server.id);
          const transport = server.command ? `stdio · ${[server.command, ...(server.args ?? [])].join(" ")}` : `http · ${server.url ?? ""}`;
          return (
            <div key={server.id} className="mx-1.5 mb-1 overflow-hidden rounded-lg">
              <button
                type="button"
                onClick={() => setOpenId(open ? undefined : server.id)}
                aria-expanded={open}
                className="text-foreground/80 hover:bg-foreground/[0.05] flex w-full min-w-0 items-center gap-2 px-2 py-1.5 text-start transition-colors"
              >
                <ChevronRightIcon className={cn("size-3 shrink-0 text-foreground/40 transition-transform duration-150", open && "rotate-90")} />
                <PlugIcon className="size-3.5 shrink-0 text-foreground/45" />
                <span className="min-w-0 flex-1 truncate text-sm">{server.name}</span>
                <span className={cn(mono, "shrink-0 text-xs text-foreground/40")}>{server.toolCount ?? 0} {t("mcp.tools")}</span>
                <span
                  className={cn("size-1.5 shrink-0 rounded-full", mcpAvailable(server) ? "bg-emerald-500" : server.oauth ? "bg-amber-500" : "bg-foreground/25")}
                  title={connecting ? t("mcp.connectingStatus") : mcpAvailable(server) ? t(server.connected ? "mcp.connectedStatus" : "mcp.standbyStatus") : t("mcp.disconnectedStatus")}
                />
              </button>
              {open && (
                <div className="px-3 pb-2.5 pt-1">
                  <p className={cn(mono, "truncate text-xs text-foreground/45")} title={transport}>{transport}</p>
                  <p className="mt-1 flex items-center gap-1.5 text-xs text-foreground/50">{connecting && <LoaderCircleIcon className="settings-spin size-3 shrink-0" aria-hidden="true" />}{connecting ? t("mcp.connectingStatus") : mcpAvailable(server) ? t(server.connected ? "mcp.connectedStatus" : "mcp.standbyStatus") : t("mcp.disconnectedStatus")}</p>
                  <div className="mt-2 flex items-center gap-1.5">
                    {server.oauth && !mcpAvailable(server) && !connecting && (
                      <button
                        type="button"
                        onClick={() => send({ type: "mcp.oauth.begin", requestId: rid(), serverId: server.id })}
                        className="rounded-md bg-amber-500/15 px-2 py-1 text-xs font-medium text-amber-600 transition-colors hover:bg-amber-500/25 dark:text-amber-400"
                      >
                        {t("mcp.authorize")}
                      </button>
                    )}
                    {!mcpAvailable(server) && (
                      <button
                        type="button"
                        disabled={connecting}
                        onClick={() => reconnect(server.id)}
                        className="rounded-md bg-foreground/[0.07] px-2 py-1 text-xs font-medium text-foreground/75 transition-colors hover:bg-foreground/[0.12]"
                      >
                        {t("dock.mcpReconnect")}
                      </button>
                    )}
                    <button
                      type="button"
                      aria-label={t("mcp.delete", { name: server.name })}
                      onClick={() => void remove(server.id, server.name, server.oauth?.tokenSecretKey)}
                      className="ms-auto rounded-md p-1 text-foreground/40 transition-colors hover:text-red-500"
                    >
                      <Trash2Icon className="size-3.5" />
                    </button>
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </FadeScroll>
    </div>
  );
}

export function DockSkillsView({ workspaceId, refreshNonce }: { workspaceId?: string; refreshNonce: number }) {
  const { t } = useLocale();
  const send = useStore((s) => s.send);
  const allSkills = useStore((s) => s.skills);
  const skills = allSkills.filter((skill) => skill.enabled !== false);
  const workspacePath = useStore((s) => workspaceById(s.workspaces, workspaceId)?.path);

  useEffect(() => {
    send({ type: "skills.list", requestId: rid(), cwd: workspacePath });
  }, [send, workspacePath, refreshNonce]);

  if (!skills.length) return <p className="px-3 py-4 text-sm text-foreground/45">{t("skills.none")}</p>;

  return (
    <FadeScroll className="min-h-0 flex-1 py-1">
      {skills.map((skill) => {
        const path = resolveFileReferencePath(skill.path, workspacePath);
        const open = () => void openPath(path ?? skill.path).catch((error) => useStore.setState({ lastError: localizeError(error) }));
        return <WorkspacePathContextMenu key={skill.id} path={path ?? skill.path} onOpenExternal={path ? open : undefined}>
          <button
            type="button"
            onClick={open}
            className="text-foreground/80 hover:bg-foreground/[0.05] flex w-full min-w-0 items-center gap-2 px-3 py-1.5 text-start transition-colors"
          >
            <SkillIcon skill={skill} className="size-4 shrink-0 text-violet-500/80 dark:text-violet-400/80" />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm">{skill.name}</span>
              {skill.description && <span className="block truncate text-xs text-foreground/45">{skill.description}</span>}
            </span>
          </button>
        </WorkspacePathContextMenu>;
      })}
    </FadeScroll>
  );
}
