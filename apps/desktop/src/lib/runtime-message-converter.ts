import type { ThreadMessageLike } from "@assistant-ui/react";
import type { ChatMessage, ToolCall } from "../store";
import { assistantMessageContent } from "./assistant-message-parts";
import { appendSubagentImages, type subagentImagesByRun } from "./subagent-images";
import { QONE_FILE_PROVIDER } from "./message-file-preview";
import { withoutMessageQuote } from "./message-quote";

export interface MessageConversionContext {
  imagePreviews: Readonly<Record<string, string>>;
  toolCallsByRun: ReadonlyMap<string, readonly ToolCall[]>;
  imageWindows: ReadonlyMap<string, { after?: number; through?: number }>;
  childImagesByRun: ReturnType<typeof subagentImagesByRun>;
  goalKickoffIds?: ReadonlySet<string>;
  running: boolean;
  imageModel: boolean;
  imageGenerationError?: { content: string };
  chatRunErrorDetail?: string;
}

// assistant-ui also caches by input identity. Preconvert with explicit local
// dependencies, so affected messages get new identities without flushing history.
export function createMessageConverter() {
  type CacheEntry = {
    fastStaticAssistant: boolean;
    dependencies: unknown[] | null;
    message: ThreadMessageLike;
  };
  const cache = new WeakMap<ChatMessage, CacheEntry>();
  return (message: ChatMessage, context: MessageConversionContext): ThreadMessageLike => {
    const role = message.role === "assistant" ? "assistant" : "user";
    const streaming = role === "assistant" && message.id === "streaming";
    const cached = cache.get(message);

    // 历史已保存的结构化助手消息在无子代理图片覆盖时完全静态，零数组分配直接命中缓存。
    if (
      cached?.fastStaticAssistant
      && (context.childImagesByRun.size === 0 || !message.runId || !context.childImagesByRun.has(message.runId))
    ) {
      return cached.message;
    }

    const calls = role === "assistant" && !message.parts && message.runId
      ? context.toolCallsByRun.get(message.runId) ?? [] : [];
    const rawChildImages = role === "assistant" && message.runId && context.childImagesByRun.size > 0
      ? context.childImagesByRun.get(message.runId) : undefined;
    const window = rawChildImages ? context.imageWindows.get(message.id) : undefined;
    const images = rawChildImages
      ? rawChildImages.filter((image) =>
        (window?.after === undefined || image.startedAt > window.after)
        && (window?.through === undefined || image.startedAt <= window.through))
      : [];
    const failure = role === "assistant" && message.id.startsWith("image-error:")
      ? context.imageGenerationError : undefined;
    const goalKickoff = role === "user" && Boolean(context.goalKickoffIds?.has(message.id));

    const fastStaticAssistant = role === "assistant"
      && !streaming
      && Boolean(message.parts)
      && !message.id.startsWith("image-error:")
      && images.length === 0;

    let dependencies: unknown[] | null = null;
    if (!fastStaticAssistant) {
      dependencies = role === "user"
        ? [message.content, message.quote?.text, message.quote?.messageId, message.communication, goalKickoff,
          ...(message.attachments ?? []).flatMap((attachment) => attachment.type === "image" && attachment.localPath
            ? [context.imagePreviews[attachment.localPath]] : [])]
        : [streaming && context.running, streaming && context.imageModel,
          failure?.content, failure ? context.chatRunErrorDetail : undefined,
          calls.length, ...calls,
          ...images.flatMap((image) => [image.image, image.filename, image.startedAt])];
      if (cached?.dependencies && cached.dependencies.length === dependencies.length) {
        let same = true;
        for (let i = 0; i < dependencies.length; i++) {
          if (!Object.is(dependencies[i], cached.dependencies[i])) { same = false; break; }
        }
        if (same) return cached.message;
      }
    }

    const createdAt = cached?.message.createdAt ?? new Date(message.createdAt ?? Date.now());
    let converted: ThreadMessageLike;
    if (role === "user") {
      const text = withoutMessageQuote(message.content, message.quote);
      converted = {
        id: message.id, role, createdAt,
        content: [
          ...(text ? [{ type: "text" as const, text }] : []),
          ...(message.attachments ?? []).map((attachment) => {
            const image = attachment.localPath ? context.imagePreviews[attachment.localPath] : attachment.data;
            return attachment.type === "image" && image
              ? { type: "image" as const, image, filename: attachment.name, providerMetadata: attachment.localPath
                ? { [QONE_FILE_PROVIDER]: { localPath: attachment.localPath, isDirectory: false } } : undefined }
              : {
                type: "file" as const,
                filename: attachment.name,
                mimeType: attachment.mimeType,
                data: attachment.data,
                providerMetadata: attachment.localPath
                  ? { [QONE_FILE_PROVIDER]: { localPath: attachment.localPath, isDirectory: attachment.type === "folder" } }
                  : undefined,
              };
          }),
        ],
        metadata: message.quote || message.communication || goalKickoff ? { custom: {
          ...(message.quote ? { quote: message.quote } : {}),
          ...(message.communication ? { qoneAgentCommunication: message.communication } : {}),
          ...(goalKickoff ? { qoneGoalKickoff: true } : {}),
        } } : undefined,
      };
    } else {
      const content = appendSubagentImages(assistantMessageContent(message, calls, streaming), images);
      const generating = streaming && context.running && context.imageModel && content.length === 0;
      converted = {
        id: message.id, role, createdAt, content,
        metadata: generating || failure ? { custom: { qoneImageGeneration: generating
          ? { prompt: message.content, generating: true }
          : { prompt: failure!.content, error: context.chatRunErrorDetail } } } : undefined,
        status: streaming && context.running ? { type: "running" } : { type: "complete", reason: "stop" },
      };
    }
    cache.set(message, { fastStaticAssistant, dependencies, message: converted });
    return converted;
  };
}

export const convertedMessage = (message: ThreadMessageLike): ThreadMessageLike => message;
