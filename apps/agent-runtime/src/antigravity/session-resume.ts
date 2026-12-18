import { createLogger } from "@qone/shared";
import { googleVerificationUrl } from "@qone/protocol";
import {
  isAcpAuthRequiredError,
  type AcpMcpServerSpec,
  type AcpSessionNewResult,
  type AntigravityAcpClient,
} from "./acp-client.js";

const log = createLogger("antigravity-runtime");

/** What a QoneAgent session needs to resume its ACP session after the agy process (or the runtime) restarts. */
export interface AcpSessionRecord {
  acpSessionId: string;
  cwd: string;
  ownRunIds: string[];
  syncedAt: number;
  /** Hash of the on-demand tool catalog this ACP session last received. */
  catalogKey?: string;
  /** Hash of the web access route memory this ACP session last received. */
  webContextKey?: string;
  /** agy's last reported context window usage, shown until the resumed session reports again. */
  contextUsage?: { tokens: number; contextWindow: number };
}

export interface AcpSessionStore {
  get(sessionId: string): AcpSessionRecord | undefined;
  set(sessionId: string, record: AcpSessionRecord | undefined): void;
}

/** ponytail: run ids only filter replayed history; the newest ones are all that matter. */
const MAX_REMEMBERED_RUN_IDS = 200;

export function toSessionRecord(slot: {
  acpSessionId: string;
  cwd: string;
  ownRunIds: Set<string>;
  syncedAt: number;
  catalogKey?: string;
  webContextKey?: string;
  contextUsage?: AcpSessionRecord["contextUsage"];
}): AcpSessionRecord {
  return {
    acpSessionId: slot.acpSessionId,
    cwd: slot.cwd,
    ownRunIds: [...slot.ownRunIds].slice(-MAX_REMEMBERED_RUN_IDS),
    syncedAt: slot.syncedAt,
    ...(slot.catalogKey ? { catalogKey: slot.catalogKey } : {}),
    ...(slot.webContextKey ? { webContextKey: slot.webContextKey } : {}),
    ...(slot.contextUsage ? { contextUsage: slot.contextUsage } : {}),
  };
}

/** Resume the session's previous ACP session when agy supports it, otherwise start a new one. */
export async function openAcpSession(
  client: AntigravityAcpClient,
  store: AcpSessionStore | undefined,
  sessionId: string,
  cwd: string,
  freshContext: boolean,
  mcpServers: AcpMcpServerSpec[],
  systemPrompt: string,
): Promise<{ created: AcpSessionNewResult; record?: AcpSessionRecord }> {
  // agy's documented `_meta.antigravity.systemPrompt.append`; resume re-applies it so Qone.md edits take effect.
  const meta = systemPrompt ? { antigravity: { systemPrompt: { append: systemPrompt } } } : undefined;
  const record = freshContext ? undefined : store?.get(sessionId);
  if (record && record.cwd === cwd && client.capabilities?.sessionCapabilities?.resume) {
    try {
      const created = await client.resumeSession(record.acpSessionId, cwd, mcpServers, meta);
      return { created: { ...created, sessionId: created.sessionId || record.acpSessionId }, record };
    } catch (error) {
      if (isAcpAuthRequiredError(error)) throw error;
      log.warn("antigravity session resume failed, starting a new session", { sessionId, error: googleVerificationUrl(String(error)) ? "Google verification required" : String(error) });
    }
  }
  if (record) store?.set(sessionId, undefined);
  return { created: await client.createSession(cwd, mcpServers, meta) };
}
