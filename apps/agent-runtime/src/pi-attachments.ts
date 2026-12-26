import { runtimeText, runtimeError } from "./runtime-localization";
import type { CompactionEntry, FileEntry } from "@earendil-works/pi-coding-agent";
import type { ImageContent } from "@earendil-works/pi-ai";
import { readFile } from "node:fs/promises";
import { composerRuntimePrompt, parseMcpCommand, type MessageAttachmentInfo } from "@qone/protocol";
import { safeToolName } from "@qone/mcp";
import { googleMediaContent, isGoogleGeminiApi, localMediaMarker } from "./google-media.js";
import type { MediaCapability } from "./media-capabilities.js";
import { isAntigravitySource } from "./antigravity/history.js";
import { pairToolMessages } from "./tool-call-pairing.js";

export interface PersistedPiMessage {
  role: string;
  content: string;
  attachments?: MessageAttachmentInfo[];
  createdAt: number;
  rawMessage?: unknown;
  compaction?: Pick<CompactionEntry, "summary" | "tokensBefore" | "details" | "systemMessage">;
}

export function videoAttachmentNotice(attachments: readonly MessageAttachmentInfo[] | undefined, refs: Map<string, MessageAttachmentInfo>): string {
  if (!attachments?.length) return "";
  const escape = (value: string) => value.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);
  const lines = attachments.flatMap((attachment) => {
    if (!attachment.mimeType.startsWith("video/")) return [];
    const id = crypto.randomUUID();
    refs.set(id, attachment);
    return [`<attachment id="${id}" name="${escape(attachment.name)}" mime="${escape(attachment.mimeType)}" />`];
  });
  return lines.length ? `<qone-media-attachments>\n${lines.join("\n")}\n</qone-media-attachments>` : "";
}

function isPiTranscriptMessage(value: unknown): value is { role: string; [key: string]: unknown } {
  if (!value || typeof value !== "object") return false;
  const role = (value as { role?: unknown }).role;
  return typeof role === "string" && [
    "user", "assistant", "toolResult", "bashExecution", "custom",
    "branchSummary", "compactionSummary",
  ].includes(role);
}

export function imageContent(attachments: readonly MessageAttachmentInfo[] = [], allowedInput?: readonly MediaCapability[]): ImageContent[] {
  return attachments.flatMap((attachment) => {
    if (attachment.type === "folder") return [];
    if (!(attachment.type === "image" || attachment.mimeType.startsWith("image/")) || (allowedInput && !allowedInput.includes("image"))) return [];
    const match = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=]+)$/i.exec(attachment.data);
    return match ? [{ type: "image" as const, data: match[2]!, mimeType: match[1]!.toLowerCase() }] : [];
  });
}

/** Read local images only when a model request needs their bytes. Persisted attachments keep paths. */
export async function materializeModelInputs(
  attachments: readonly MessageAttachmentInfo[] | undefined,
  google: boolean,
  allowedInput?: readonly MediaCapability[],
  skipUnavailable = false,
): Promise<MessageAttachmentInfo[] | undefined> {
  if (!attachments) return undefined;
  return Promise.all(attachments.map(async (attachment) => {
    if (attachment.type === "folder") return attachment;
    if (!attachment.localPath || attachment.data) return attachment;
    const image = /^image\/(?:png|jpeg|webp|gif)$/i.test(attachment.mimeType)
      && (!allowedInput || allowedInput.includes("image"));
    if (!image && !(google && attachment.mimeType === "application/pdf")) return attachment;
    try {
      const bytes = await readFile(attachment.localPath);
      return { ...attachment, data: `data:${attachment.mimeType};base64,${bytes.toString("base64")}` };
    } catch (error) {
      if (skipUnavailable) return attachment;
      throw runtimeError("pi-attachments.could_not_read_local_attachment", { p0: attachment.localPath }, { cause: error });
    }
  }));
}

export function promptWithAttachments(message: string, attachments: readonly (MessageAttachmentInfo & { temporary?: boolean })[] = [], nativeMedia: boolean | "audio" = false, allowedInput?: readonly MediaCapability[]): string {
  const escapeName = (name: string) => name.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);
  const files = attachments.flatMap((attachment) => {
    if (attachment.type === "folder") return attachment.localPath
      ? [`<attachment type="folder" name="${escapeName(attachment.name)}" path="${escapeName(attachment.localPath)}" />`]
      : [runtimeText("pi-attachments.folder_attachment_no_readable_local_path_attach_it_again", { p0: escapeName(attachment.name) })];
    if (attachment.type === "image" || attachment.mimeType.startsWith("image/")) return attachment.localPath
      ? [`<attachment name="${escapeName(attachment.name)}" path="${escapeName(attachment.localPath)}" />`]
      : [];
    if (attachment.type !== "file") return [];
    const canUseNativeMedia = nativeMedia && /^(?:audio|video)\//i.test(attachment.mimeType)
      && (nativeMedia !== "audio" || attachment.mimeType.startsWith("audio/"))
      && (!allowedInput || (attachment.mimeType.startsWith("video/") ? allowedInput.includes("video") : allowedInput.includes("audio")));
    if (canUseNativeMedia && attachment.localPath) return [localMediaMarker(attachment.localPath, attachment.mimeType, attachment.temporary === true)];
    if (/^(?:audio|video)\//i.test(attachment.mimeType)) {
      return [
        ...(attachment.localPath ? [`<attachment name="${escapeName(attachment.name)}" path="${escapeName(attachment.localPath)}" />`] : []),
        `<media name="${escapeName(attachment.name)}" mime="${escapeName(attachment.mimeType)}" />`,
      ];
    }
    if (!attachment.localPath) {
      if (/^(?:text\/|application\/(?:json|xml)(?:$|;))/i.test(attachment.mimeType)) {
        const encoded = /^data:[^,]*;base64,([A-Za-z0-9+/=]+)$/i.exec(attachment.data)?.[1];
        if (encoded) {
          try {
            const content = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(encoded, "base64"));
            return [`<attachment name="${escapeName(attachment.name)}">\n${content}\n</attachment>`];
          } catch { /* Invalid text must not be inserted into the model context as replacement characters. */ }
        }
      }
      return [runtimeText("pi-attachments.attachment_no_readable_local_path_attach_it_again_from", { p0: escapeName(attachment.name) })];
    }
    return [`<attachment name="${escapeName(attachment.name)}" path="${escapeName(attachment.localPath)}" />`];
  });
  return [message.trim(), ...files].filter(Boolean).join("\n\n") || runtimeText("pi-attachments.please_analyze_the_attachment");
}

function normalizeAssistantUsage(rawUsage: unknown): {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
} {
  const usage = rawUsage && typeof rawUsage === "object" && !Array.isArray(rawUsage)
    ? rawUsage as Record<string, unknown>
    : {};
  const rawCost = usage.cost && typeof usage.cost === "object" && !Array.isArray(usage.cost)
    ? usage.cost as Record<string, unknown>
    : {};
  const input = Number(usage.input ?? usage.inputTokens ?? 0) || 0;
  const output = Number(usage.output ?? usage.outputTokens ?? 0) || 0;
  const cacheRead = Number(usage.cacheRead ?? usage.cacheReadTokens ?? 0) || 0;
  const cacheWrite = Number(usage.cacheWrite ?? usage.cacheWriteTokens ?? 0) || 0;
  const totalTokens = Number(usage.totalTokens ?? usage.total ?? 0) || (input + output + cacheRead + cacheWrite);
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens,
    cost: {
      input: Number(rawCost.input ?? 0) || 0,
      output: Number(rawCost.output ?? 0) || 0,
      cacheRead: Number(rawCost.cacheRead ?? 0) || 0,
      cacheWrite: Number(rawCost.cacheWrite ?? 0) || 0,
      total: Number(rawCost.total ?? 0) || 0,
    },
  };
}

/** Antigravity stored display names such as `mcp:server:tool`; model APIs only accept `^[a-zA-Z0-9_-]{1,64}$`. */
function modelToolName(name: unknown): string {
  if (typeof name !== "string" || !name) return "tool";
  return /^[a-zA-Z0-9_-]{1,64}$/.test(name) ? name : safeToolName(name);
}

function normalizeAssistantContent(rawContent: unknown): unknown[] {
  if (typeof rawContent === "string") return rawContent ? [{ type: "text", text: rawContent }] : [];
  if (!Array.isArray(rawContent)) return [];
  return rawContent.flatMap((block): unknown[] => {
    if (!block || typeof block !== "object" || Array.isArray(block)) return [];
    const rec = block as Record<string, unknown>;
    if (rec.type === "toolCall") {
      const args = rec.arguments && typeof rec.arguments === "object" && !Array.isArray(rec.arguments)
        ? rec.arguments
        : {};
      return [{ ...rec, name: modelToolName(rec.name), arguments: args }];
    }
    if (rec.type === "text" || rec.type === "thinking") return [rec];
    // Pi assistant messages hold nothing else; generated media stays visible to the model by name.
    return typeof rec.filename === "string" ? [{ type: "text", text: `[${String(rec.type)}: ${rec.filename}]` }] : [];
  });
}

/**
 * 兜底修复历史落库的非完整 Pi 消息（例如旧版本 Antigravity 落库时缺失 `usage.totalTokens`、
 * provider 元数据或成对 `toolResult`），确保跨模型切换与自动压缩不再崩溃。
 * Antigravity 的 usage 是整轮多步请求的计费累加，且对应 agy 自己裁剪过的上下文，不是这份 transcript 的大小；
 * 保留它会让 Pi 用它当上下文用量，把实际 60 万 token 的历史显示成 22 万并据此判断是否压缩。
 */
function normalizeRestoredPiMessages(
  rawMessages: readonly unknown[],
  fallbackCreatedAt: number,
  allToolResultIds: Set<string>,
  model?: { api: string; provider: string; id: string },
): unknown[] {
  const normalized: unknown[] = [];
  for (const item of rawMessages) {
    const rec = item && typeof item === "object" ? item as Record<string, unknown> : undefined;
    if (!rec) continue;
    if (rec.role === "assistant") {
      const content = normalizeAssistantContent(rec.content);
      const stopReason = typeof rec.stopReason === "string" && rec.stopReason ? rec.stopReason : "stop";
      const fixed = {
        ...rec,
        content,
        api: typeof rec.api === "string" && rec.api ? rec.api : (model?.api ?? "unknown"),
        provider: typeof rec.provider === "string" && rec.provider ? rec.provider : (model?.provider ?? "unknown"),
        model: typeof rec.model === "string" && rec.model ? rec.model : (model?.id ?? "unknown"),
        usage: normalizeAssistantUsage(isAntigravitySource(rec) ? undefined : rec.usage),
        stopReason,
        timestamp: typeof rec.timestamp === "number" && Number.isFinite(rec.timestamp) ? rec.timestamp : fallbackCreatedAt,
      };
      normalized.push(fixed);
      // 仅对正常完成的孤立 toolCall 补齐配对 toolResult；aborted/error 轮次会被 transformMessages 跳过，避免生成孤立 toolResult。
      if (stopReason !== "error" && stopReason !== "aborted") {
        for (const block of content) {
          const call = block && typeof block === "object" ? block as Record<string, unknown> : undefined;
          if (call?.type === "toolCall" && typeof call.id === "string" && call.id && !allToolResultIds.has(call.id)) {
            allToolResultIds.add(call.id);
            normalized.push({
              role: "toolResult",
              toolCallId: call.id,
              toolName: call.name,
              content: [{ type: "text", text: "Completed" }],
              isError: false,
              timestamp: fallbackCreatedAt,
            });
          }
        }
      }
      continue;
    }
    if (rec.role === "toolResult") {
      const content = Array.isArray(rec.content)
        ? rec.content
        : typeof rec.content === "string"
          ? [{ type: "text", text: rec.content }]
          : [{ type: "text", text: "" }];
      normalized.push({
        ...rec,
        toolName: modelToolName(rec.toolName),
        content: withoutEditedFileBodies(content, rec.details),
        isError: typeof rec.isError === "boolean" ? rec.isError : false,
        timestamp: typeof rec.timestamp === "number" && Number.isFinite(rec.timestamp) ? rec.timestamp : fallbackCreatedAt,
      });
      continue;
    }
    normalized.push(rec);
  }
  return normalized;
}

/** Antigravity rows saved before the fix put the whole edited file (also kept in details.fileChanges) after `Edited <path>`. */
function withoutEditedFileBodies(content: unknown[], details: unknown): unknown[] {
  const changes = (details as { fileChanges?: unknown } | undefined)?.fileChanges;
  if (!Array.isArray(changes)) return content;
  const bodies = changes.map((change) => (change as { newContent?: unknown })?.newContent)
    .filter((body): body is string => typeof body === "string" && body.length > 0);
  return content.map((block) => {
    const text = (block as { type?: unknown; text?: unknown })?.text;
    if ((block as { type?: unknown }).type !== "text" || typeof text !== "string" || !text.startsWith("Edited ")) return block;
    return { ...(block as object), text: bodies.reduce((value, body) => value.split(`\n${body}`).join(""), text) };
  });
}

/** Pair before Pi picks compaction cut points, so a cut never separates a call from its result. */
function pairSessionEntries(entries: FileEntry[]): FileEntry[] {
  const paired = pairToolMessages(entries,
    (entry) => entry.type === "message" ? entry.message : undefined,
    (entry, message) => ({ ...entry, message }) as FileEntry);
  const first = paired.find((entry) => entry.type !== "session");
  // Pi scans backwards for the last nonzero usage. Across an ACP handoff that
  // would be the previous Pi model's unprojected prefix, not the replay below.
  let beforeAcp = false;
  for (let i = paired.length - 1; i >= 0; i--) {
    const entry = paired[i]!;
    if (entry.type === "compaction") break;
    if (entry.type !== "message" || entry.message.role !== "assistant") continue;
    if (isAntigravitySource(entry.message)) beforeAcp = true;
    else if (beforeAcp) entry.message.usage = normalizeAssistantUsage(undefined);
  }
  let parentId: string | null = null;
  return paired.map((entry) => {
    if (entry.type === "session") return entry;
    const linked = { ...entry, parentId, ...(entry.type === "compaction" && first ? { firstKeptEntryId: first.id } : {}) };
    parentId = entry.id;
    return linked;
  });
}

/**
 * Rebuild the Pi transcript from the product database. Pi's own session files
 * are deliberately not the product source of truth, so a runtime restart must
 * recreate the in-memory SessionManager from the SQLite messages.
 */
export function createPiSessionEntries(
  cwd: string,
  messages: PersistedPiMessage[],
  model?: { api: string; provider: string; id: string },
  allowedInput?: readonly MediaCapability[],
  // Pi sends this id as prompt_cache_key / session-id; a rebuilt session must
  // reuse it or provider cache routing restarts on every rebuild.
  sessionId: string = crypto.randomUUID(),
): FileEntry[] {
  // 跨所有持久化行预扫描已存在的 toolResult，避免子代理逐行落库时重复合成 toolResult。
  const allToolResultIds = new Set<string>();
  for (const message of messages) {
    const items = Array.isArray(message.rawMessage) ? message.rawMessage : message.rawMessage ? [message.rawMessage] : [];
    for (const item of items) {
      const rec = item && typeof item === "object" ? item as Record<string, unknown> : undefined;
      if (rec?.role === "toolResult" && typeof rec.toolCallId === "string" && rec.toolCallId) {
        allToolResultIds.add(rec.toolCallId);
      }
    }
  }
  const header: FileEntry = {
    type: "session",
    version: 3,
    id: sessionId,
    timestamp: new Date().toISOString(),
    cwd,
  };
  let parentId: string | null = null;
  const entries: FileEntry[] = [header];
  for (const message of messages) {
    if (message.compaction) {
      const id = crypto.randomUUID();
      entries.push({ ...message.compaction, type: "compaction", id, parentId, firstKeptEntryId: id,
        timestamp: new Date(message.createdAt).toISOString() });
      parentId = id;
      continue;
    }
    const rawEntry = message.rawMessage && typeof message.rawMessage === "object"
      ? message.rawMessage as Record<string, unknown> : undefined;
    if (rawEntry?.type === "custom" && typeof rawEntry.customType === "string") {
      const id = crypto.randomUUID();
      entries.push({
        ...rawEntry,
        type: "custom",
        id,
        parentId,
        timestamp: typeof rawEntry.timestamp === "string" ? rawEntry.timestamp : new Date(message.createdAt).toISOString(),
      } as FileEntry);
      parentId = id;
      continue;
    }
    const rawMessages = Array.isArray(message.rawMessage) ? message.rawMessage : message.rawMessage === undefined ? [] : [message.rawMessage];
    if (rawMessages.length && rawMessages.every(isPiTranscriptMessage)) {
      for (const rawMessage of normalizeRestoredPiMessages(rawMessages, message.createdAt, allToolResultIds, model)) {
        const id = crypto.randomUUID();
        entries.push({ type: "message", id, parentId, timestamp: new Date(message.createdAt).toISOString(), message: rawMessage } as FileEntry);
        parentId = id;
      }
      continue;
    }
    if (isPiTranscriptMessage(message.rawMessage)) {
      for (const rawMessage of normalizeRestoredPiMessages([message.rawMessage], message.createdAt, allToolResultIds, model)) {
        const id = crypto.randomUUID();
        entries.push({ type: "message", id, parentId, timestamp: new Date(message.createdAt).toISOString(), message: rawMessage } as FileEntry);
        parentId = id;
      }
      continue;
    }
    if (message.role !== "user" && message.role !== "assistant") continue;
    // Assistant messages require provider metadata in Pi's transcript format.
    // When no model is configured yet, keep the user side of the conversation;
    // the first configured run will establish the assistant model metadata.
    if (message.role === "assistant" && !model) continue;
    const id = crypto.randomUUID();
    const base = { type: "message" as const, id, parentId, timestamp: new Date(message.createdAt).toISOString() };
    const isGoogle = isGoogleGeminiApi(model?.api);
    const isCompletions = model?.api === "openai-completions";
    const images = isGoogle ? googleMediaContent(message.attachments, allowedInput)
      : [...imageContent(message.attachments, allowedInput), ...(isCompletions ? googleMediaContent(message.attachments?.filter((item) => item.mimeType.startsWith("audio/")), allowedInput) : [])];
    const text = message.role === "user" ? composerRuntimePrompt(message.content).text : message.content;
    const prompt = promptWithAttachments(message.role === "user" ? parseMcpCommand(text)?.text ?? text : text, message.attachments, Boolean(allowedInput?.includes("video") || allowedInput?.includes("audio")), allowedInput);
    const value = message.role === "user"
      ? { ...base, message: { role: "user" as const, content: images.length ? [
          { type: "text" as const, text: prompt },
          ...images,
        ] : prompt, timestamp: message.createdAt } }
      : {
          ...base,
          message: {
            role: "assistant" as const,
            content: [{ type: "text" as const, text: message.content }],
            api: model!.api,
            provider: model!.provider,
            model: model!.id,
            usage: {
              input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: "stop" as const,
            timestamp: message.createdAt,
          },
        };
    entries.push(value as FileEntry);
    parentId = id;
  }
  return pairSessionEntries(entries);
}


