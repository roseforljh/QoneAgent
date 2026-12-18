import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, Copy, ExternalLink, LoaderCircle, Upload, X } from "lucide-react";
import type { McpServerInfo } from "@qone/protocol";
import { useLocale } from "../../localization";
import { openUrl } from "../../lib/desktop-bridge";
import { useCopyToClipboard } from "../../hooks/use-copy-to-clipboard";
import { cn } from "../../lib/utils";
import gmailIcon from "../../assets/google-workspace/gmail.png";
import driveIcon from "../../assets/google-workspace/drive.png";
import docsIcon from "../../assets/google-workspace/docs.png";
import sheetsIcon from "../../assets/google-workspace/sheets.png";
import slidesIcon from "../../assets/google-workspace/slides.png";
import calendarIcon from "../../assets/google-workspace/calendar.png";
import chatIcon from "../../assets/google-workspace/chat.png";
import tasksIcon from "../../assets/google-workspace/tasks.png";
import peopleIcon from "../../assets/google-workspace/people.png";
import "./google-workspace-dialog.css";

export const GOOGLE_WORKSPACE_PRESET_ID = "mcp-google-workspace";
export const GOOGLE_WORKSPACE_TOKEN_KEY = "mcp.oauth:mcp-google-workspace";
export const GOOGLE_WORKSPACE_SECRET_KEY = "mcp.env:mcp-google-workspace/oauth-client-secret";
const GOOGLE_OAUTH_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GOOGLE_OAUTH_REDIRECT_URI = "http://127.0.0.1:17891/mcp/oauth/callback";
const GOOGLE_PERSONAL_SETUP_URL = "https://console.cloud.google.com/auth/overview/personal?apis=ws,wsmcp,tasksmcp&clientType=desktop&isAgent=true";
const GOOGLE_MCP_DOCS_URL = "https://developers.google.com/workspace/guides/configure-mcp-servers";

export interface GoogleWorkspaceServiceDef {
  id: string;
  label: string;
  url: string;
  icon: string;
  tools: number;
  scopes: string[];
  defaultChecked?: boolean;
}

// 官方 9 个 GA Google Workspace MCP 端点与对应最小完整 OAuth scope（源自 developers.google.com/workspace/guides/configure-mcp-servers）
export const GOOGLE_WORKSPACE_SERVICES: GoogleWorkspaceServiceDef[] = [
  {
    id: "mcp-google-gmail",
    label: "Gmail",
    url: "https://gmailmcp.googleapis.com/mcp/v1",
    icon: gmailIcon,
    tools: 30,
    defaultChecked: true,
    scopes: [
      "https://www.googleapis.com/auth/gmail.readonly",
      "https://www.googleapis.com/auth/gmail.compose",
      "https://www.googleapis.com/auth/gmail.modify",
      "https://www.googleapis.com/auth/gmail.settings.basic",
    ],
  },
  {
    id: "mcp-google-drive",
    label: "Drive",
    url: "https://drivemcp.googleapis.com/mcp/v1",
    icon: driveIcon,
    tools: 18,
    defaultChecked: true,
    scopes: [
      "https://www.googleapis.com/auth/drive.readonly",
      "https://www.googleapis.com/auth/drive.file",
    ],
  },
  {
    id: "mcp-google-docs",
    label: "Docs",
    url: "https://docsmcp.googleapis.com/mcp/v1",
    icon: docsIcon,
    tools: 2,
    defaultChecked: true,
    scopes: [
      "https://www.googleapis.com/auth/drive.readonly",
      "https://www.googleapis.com/auth/drive.file",
      "https://www.googleapis.com/auth/documents.readonly",
      "https://www.googleapis.com/auth/documents",
    ],
  },
  {
    id: "mcp-google-sheets",
    label: "Sheets",
    url: "https://sheetsmcp.googleapis.com/mcp/v1",
    icon: sheetsIcon,
    tools: 9,
    defaultChecked: true,
    scopes: [
      "https://www.googleapis.com/auth/drive.readonly",
      "https://www.googleapis.com/auth/drive.file",
      "https://www.googleapis.com/auth/spreadsheets.readonly",
      "https://www.googleapis.com/auth/spreadsheets",
    ],
  },
  {
    id: "mcp-google-slides",
    label: "Slides",
    url: "https://slidesmcp.googleapis.com/mcp/v1",
    icon: slidesIcon,
    tools: 4,
    scopes: [
      "https://www.googleapis.com/auth/drive.readonly",
      "https://www.googleapis.com/auth/drive.file",
      "https://www.googleapis.com/auth/presentations.readonly",
      "https://www.googleapis.com/auth/presentations",
    ],
  },
  {
    id: "mcp-google-calendar",
    label: "Calendar",
    url: "https://calendarmcp.googleapis.com/mcp/v1",
    icon: calendarIcon,
    tools: 9,
    defaultChecked: true,
    scopes: [
      "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
      "https://www.googleapis.com/auth/calendar.events.freebusy",
      "https://www.googleapis.com/auth/calendar.events.readonly",
      "https://www.googleapis.com/auth/calendar.events",
    ],
  },
  {
    id: "mcp-google-chat",
    label: "Chat",
    url: "https://chatmcp.googleapis.com/mcp/v1",
    icon: chatIcon,
    tools: 14,
    scopes: [
      "https://www.googleapis.com/auth/chat.spaces.readonly",
      "https://www.googleapis.com/auth/chat.memberships.readonly",
      "https://www.googleapis.com/auth/chat.messages.readonly",
      "https://www.googleapis.com/auth/chat.messages.create",
      "https://www.googleapis.com/auth/chat.users.readstate",
      "https://www.googleapis.com/auth/chat.users.spacesettings",
      "https://www.googleapis.com/auth/chat.memberships",
      "https://www.googleapis.com/auth/chat.messages.reactions.create",
      "https://www.googleapis.com/auth/chat.spaces.create",
    ],
  },
  {
    id: "mcp-google-tasks",
    label: "Tasks",
    url: "https://tasksmcp.googleapis.com/mcp/v1",
    icon: tasksIcon,
    tools: 12,
    scopes: [
      "https://www.googleapis.com/auth/tasks.readonly",
      "https://www.googleapis.com/auth/tasks",
    ],
  },
  {
    id: "mcp-google-people",
    label: "People",
    url: "https://people.googleapis.com/mcp/v1",
    icon: peopleIcon,
    tools: 3,
    scopes: [
      "https://www.googleapis.com/auth/directory.readonly",
      "https://www.googleapis.com/auth/userinfo.profile",
      "https://www.googleapis.com/auth/contacts.readonly",
    ],
  },
];

export function googleWorkspaceService(server: Pick<McpServerInfo, "id" | "url">): GoogleWorkspaceServiceDef | undefined {
  return GOOGLE_WORKSPACE_SERVICES.find((service) => service.id === server.id || (Boolean(server.url) && service.url === server.url));
}

export function isGoogleWorkspaceServer(server: Pick<McpServerInfo, "id" | "url">): boolean {
  return Boolean(googleWorkspaceService(server));
}

export function GoogleWorkspaceDialog({
  open,
  servers,
  onClose,
  onSubmit,
}: {
  open: boolean;
  servers: McpServerInfo[];
  onClose: () => void;
  onSubmit: (configs: McpServerInfo[], disabledIds: string[], clientSecret?: string) => Promise<void>;
}) {
  const { t } = useLocale();
  const { isCopied, copyToClipboard } = useCopyToClipboard();
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [importError, setImportError] = useState<string>();
  const fileInputRef = useRef<HTMLInputElement>(null);

  const existing = servers.filter(isGoogleWorkspaceServer);
  const hasSavedSecret = existing.some((server) => server.oauth?.clientSecret === `$${GOOGLE_WORKSPACE_SECRET_KEY}`);

  useEffect(() => {
    if (!open) return;
    const current = servers.filter(isGoogleWorkspaceServer);
    setClientId(current.find((server) => server.oauth?.clientId)?.oauth?.clientId ?? "");
    setClientSecret("");
    setImportError(undefined);
    setSelected(
      current.length > 0
        ? current.filter((server) => !server.disabled).map((server) => server.id).filter((id) => GOOGLE_WORKSPACE_SERVICES.some((service) => service.id === id))
        : GOOGLE_WORKSPACE_SERVICES.filter((service) => service.defaultChecked).map((service) => service.id),
    );
    // 仅在弹窗打开瞬间初始化，避免后台 mcp.list 刷新冲掉用户输入。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const importClientJson = async (file: File | undefined) => {
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text()) as { installed?: Record<string, unknown>; web?: Record<string, unknown>; client_id?: unknown; client_secret?: unknown };
      const node = parsed.installed ?? parsed.web ?? parsed;
      const id = typeof node.client_id === "string" ? node.client_id.trim() : "";
      const secret = typeof node.client_secret === "string" ? node.client_secret.trim() : "";
      if (!id) { setImportError(t("mcp.googleImportInvalid")); return; }
      setClientId(id);
      if (secret) setClientSecret(secret);
      setImportError(undefined);
    } catch {
      setImportError(t("mcp.googleImportInvalid"));
    }
  };

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !saving) {
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, saving, onClose]);

  if (!open) return null;

  const toggle = (id: string) => {
    setSelected((current) => current.includes(id) ? current.filter((item) => item !== id) : [...current, id]);
  };

  const canSubmit = !saving && Boolean(clientId.trim()) && (Boolean(clientSecret.trim()) || hasSavedSecret) && selected.length > 0;

  const submit = async () => {
    if (!canSubmit) return;
    const selectedSet = new Set(selected);
    const activeDefs = GOOGLE_WORKSPACE_SERVICES.filter((service) => selectedSet.has(service.id));
    const disabledIds = existing.filter((server) => !selectedSet.has(server.id) && !server.disabled).map((server) => server.id);
    const scopes = [...new Set(activeDefs.flatMap((service) => service.scopes))];
    const oauth: NonNullable<McpServerInfo["oauth"]> = {
      authorizationUrl: GOOGLE_OAUTH_AUTH_URL,
      tokenUrl: GOOGLE_OAUTH_TOKEN_URL,
      clientId: clientId.trim(),
      clientSecret: `$${GOOGLE_WORKSPACE_SECRET_KEY}`,
      offline: true,
      scopes,
      tokenSecretKey: GOOGLE_WORKSPACE_TOKEN_KEY,
    };
    const configs: McpServerInfo[] = activeDefs.map((service) => ({
      id: service.id,
      name: `Google ${service.label}`,
      url: service.url,
      transport: "http",
      protocolVersion: "2026-07-28",
      oauth,
    }));
    setSaving(true);
    try {
      await onSubmit(configs, disabledIds, clientSecret.trim() || undefined);
      onClose();
    } finally {
      setSaving(false);
    }
  };

  const allSelected = selected.length === GOOGLE_WORKSPACE_SERVICES.length;

  return createPortal(
    <div className="settings-subdialog-layer" onClick={(event) => { if (!saving && event.target === event.currentTarget) onClose(); }}>
      <div className="settings-subdialog gw-dialog" role="dialog" aria-modal="true" aria-label={t("mcp.googleTitle")}>
        <div className="settings-subdialog-header">
          <div><span>Google Workspace MCP</span><h3>{t("mcp.googleTitle")}</h3></div>
          <button type="button" className="settings-dialog-close" disabled={saving} onClick={onClose} aria-label={t("common.close")}><X size={17} /></button>
        </div>
        <p className="gw-intro">
          {t("mcp.googleHelp")}
          <button type="button" className="gw-link" onClick={() => void openUrl(GOOGLE_PERSONAL_SETUP_URL)}>
            {t("mcp.googleQuickSetup")}
            <ExternalLink size={11} aria-hidden="true" />
          </button>
          <button type="button" className="gw-link" onClick={() => void openUrl(GOOGLE_MCP_DOCS_URL)}>
            {t("mcp.googleGuide")}
            <ExternalLink size={11} aria-hidden="true" />
          </button>
        </p>
        <div className="gw-callback-bar">
          <code title={GOOGLE_OAUTH_REDIRECT_URI}>{GOOGLE_OAUTH_REDIRECT_URI}</code>
          <button type="button" className="gw-copy-btn" onClick={() => copyToClipboard(GOOGLE_OAUTH_REDIRECT_URI)}>
            {isCopied ? <Check size={12} /> : <Copy size={12} />}
            {isCopied ? t("mcp.deviceCodeCopied") : t("mcp.googleCopyCallback")}
          </button>
        </div>
        <div className="gw-section-head">
          <span>{t("mcp.googleCredentials")}</span>
          <input
            ref={fileInputRef}
            type="file"
            accept=".json,application/json"
            hidden
            onChange={(event) => { void importClientJson(event.target.files?.[0]); event.target.value = ""; }}
          />
          <button type="button" className="gw-text-btn" disabled={saving} onClick={() => fileInputRef.current?.click()}>
            <Upload size={12} aria-hidden="true" />
            {t("mcp.googleImportJson")}
          </button>
        </div>
        <div className="settings-form-grid">
          <label className="is-wide">
            {t("mcp.oauthClient")}
            <input autoFocus spellCheck={false} disabled={saving} value={clientId} onChange={(event) => setClientId(event.target.value)} placeholder="xxxx.apps.googleusercontent.com" />
          </label>
          <label className="is-wide">
            {t("mcp.googleClientSecret")}
            <input type="password" autoComplete="off" disabled={saving} value={clientSecret} onChange={(event) => setClientSecret(event.target.value)} placeholder={hasSavedSecret ? t("mcp.apiKeyKeep") : t("mcp.required")} />
          </label>
        </div>
        {importError && <p className="gw-import-error" role="alert">{importError}</p>}
        <div className="gw-services-section">
          <div className="gw-section-head">
            <span>{t("mcp.googleServices")}</span>
            <div className="gw-head-actions">
              <span className="gw-count">{selected.length} / {GOOGLE_WORKSPACE_SERVICES.length}</span>
              <button
                type="button"
                className="gw-text-btn"
                disabled={saving}
                onClick={() => setSelected(allSelected ? [] : GOOGLE_WORKSPACE_SERVICES.map((service) => service.id))}
              >
                {allSelected ? t("mcp.googleClearAll") : t("mcp.googleSelectAll")}
              </button>
            </div>
          </div>
          <div className="gw-services-grid" role="group" aria-label={t("mcp.googleServices")}>
            {GOOGLE_WORKSPACE_SERVICES.map((service) => {
              const checked = selected.includes(service.id);
              return (
                <button
                  key={service.id}
                  type="button"
                  role="checkbox"
                  aria-checked={checked}
                  disabled={saving}
                  className={cn("gw-service-chip", checked && "is-selected")}
                  onClick={() => toggle(service.id)}
                >
                  <img className="gw-service-icon" src={service.icon} alt="" aria-hidden="true" draggable={false} />
                  <span className="gw-service-name">{service.label}</span>
                  <span className="gw-service-tools">{service.tools}</span>
                  <span className="gw-service-check" aria-hidden="true">
                    {checked && <Check size={10} strokeWidth={2.75} />}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
        <div className="settings-subdialog-footer">
          <button type="button" className="settings-secondary-action" disabled={saving} onClick={onClose}>{t("common.cancel")}</button>
          <button type="button" className="settings-primary-action" disabled={!canSubmit} onClick={() => void submit()}>
            {saving && <LoaderCircle size={15} className="settings-spin" />}
            {t("mcp.googleSaveAndSignIn")}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
