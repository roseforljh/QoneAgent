import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { MessageAttachmentInfo } from "@qone/protocol";
import type { PersistedPiMessage } from "../pi-attachments.js";
import type { MemoryAddition } from "../memory/memory-context.js";
import { buildAntigravityHistoryContext } from "./history.js";

/** Per-ACP-session delivery state; everything here survives agy restarts through the session record. */
export interface TurnDeliveryState {
  ownRunIds: Set<string>;
  syncedHistoryKeys: Set<string>;
  syncedAt: number;
  catalogKey?: string;
  webContextKey?: string;
}

export interface TurnInputOptions {
  message: string;
  history?: readonly PersistedPiMessage[];
  extraContext?: string;
  /** On-demand tool namespaces; sent when the ACP session has not seen this exact catalog. */
  toolCatalog?: string;
  /** Web access route memory; sent when the ACP session has not seen this exact snapshot. */
  webContext?: string;
  /** Qone memory preferences/continuation, given what this ACP session already received. */
  memoryAddition?: (retained: readonly unknown[]) => MemoryAddition | undefined;
  hasAttachments: boolean;
  contextless: boolean;
}

const keyOf = (text: string) => createHash("sha1").update(text).digest("hex");

/**
 * The text agy receives for one turn, plus the user message to persist when memory changed it:
 * like Pi, the memory block rides on the user message, and its preference ids are recorded so the
 * next turn only sends what changed.
 */
export function buildTurnInput(state: TurnDeliveryState, opts: TurnInputOptions, isNew: boolean): { text: string; userMessage?: Record<string, unknown> } {
  // Messages up to `syncedAt` already reached this ACP session, possibly in an earlier agy process.
  const unsynced = opts.history?.filter((msg) => msg.createdAt > state.syncedAt);
  const historyBlock = opts.contextless ? "" : buildAntigravityHistoryContext(unsynced, state.ownRunIds, state.syncedHistoryKeys, isNew);
  for (const msg of opts.history ?? []) state.syncedAt = Math.max(state.syncedAt, msg.createdAt);

  let catalog = "";
  if (opts.toolCatalog) {
    const key = keyOf(opts.toolCatalog);
    if (isNew || state.catalogKey !== key) catalog = opts.toolCatalog;
    state.catalogKey = key;
  }

  let webContext = "";
  if (opts.webContext) {
    const key = keyOf(opts.webContext);
    if (isNew || state.webContextKey !== key) webContext = opts.webContext;
    state.webContextKey = key;
  }

  // A new ACP session has seen no memory block; a continuing one saw those of its own runs.
  const retained = isNew ? [] : (opts.history ?? [])
    .filter((msg) => {
      const runId = (msg as PersistedPiMessage & { runId?: unknown }).runId;
      return msg.role === "user" && typeof runId === "string" && state.ownRunIds.has(runId) && msg.rawMessage;
    })
    .map((msg) => msg.rawMessage);
  const addition = opts.memoryAddition?.(retained);
  const userText = addition ? `${opts.message}\n\n${addition.text}` : opts.message;
  // ponytail: with attachments the raw user message would drop them for Pi replays, so memory is
  // sent but not recorded; the next turn then re-sends unchanged preferences once.
  const userMessage = addition && !opts.hasAttachments
    ? { role: "user", content: userText, timestamp: Date.now(), ...(addition.preferences && { qoneMemoryPreferences: addition.preferences }) }
    : undefined;
  return { text: [opts.extraContext?.trim(), catalog, webContext, historyBlock, userText].filter(Boolean).join("\n\n"), userMessage };
}

/** ACP prompt blocks: the turn text, inline images when agy accepts them, otherwise attachment paths. */
export async function buildPromptBlocks(
  message: string,
  attachments: MessageAttachmentInfo[] | undefined,
  supportsImage: boolean,
): Promise<Array<Record<string, unknown>>> {
  const blocks: Array<Record<string, unknown>> = [];
  if (message) blocks.push({ type: "text", text: message });
  for (const attachment of attachments ?? []) {
    const mimeType = attachment.mimeType || "";
    if (supportsImage && mimeType.startsWith("image/")) {
      const inlineBase64 = attachment.data
        ? attachment.data.replace(/^data:[^;]+;base64,/i, "").trim()
        : "";
      if (inlineBase64) {
        blocks.push({ type: "image", mimeType, data: inlineBase64 });
        continue;
      }
      if (attachment.localPath) {
        try {
          const data = await readFile(attachment.localPath);
          blocks.push({ type: "image", mimeType, data: data.toString("base64") });
          continue;
        } catch { /* 读取失败退回路径引用 */ }
      }
    }
    const refPath = attachment.localPath || attachment.name;
    if (refPath) {
      blocks.push({ type: "text", text: `[Attachment: ${attachment.name} (${refPath})]` });
    }
  }
  return blocks.length ? blocks : [{ type: "text", text: "" }];
}
