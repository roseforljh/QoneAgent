import { createAssistantMessageEventStream, type Api, type AssistantMessageEventStream, type Model, type SimpleStreamOptions, type TranscriptContext } from "@earendil-works/pi-ai";
import { anthropicMediaStreamSimple } from "./anthropic-media.js";
import { googleStreamSimple } from "./google-media.js";
import { openAICompletionsStreamSimple } from "./openai-audio.js";
import { codexResponsesMediaStreamSimple, openAIResponsesMediaStreamSimple } from "./openai-responses-media.js";
import { pairToolMessages } from "./tool-call-pairing.js";
import { repairRejectedSchemas, sanitizeWireSchema, wireTools, type WireTool } from "./tool-schema-recovery.js";

function streamFor(
  model: Model<Api>, context: TranscriptContext, options: SimpleStreamOptions, input: readonly string[],
): AssistantMessageEventStream {
  switch (model.api) {
    case "google-vertex":
    case "google-generative-ai": return googleStreamSimple(model, context, options, input.includes("video"), input);
    case "openai-completions": return openAICompletionsStreamSimple(model, context, options, input);
    case "anthropic-messages": return anthropicMediaStreamSimple(model, context, options, input);
    case "openai-responses": return openAIResponsesMediaStreamSimple(model, context, options, input);
    case "openai-codex-responses": return codexResponsesMediaStreamSimple(model, context, options, input);
    default: throw new Error(`Unsupported model API: ${model.api}`);
  }
}

type Repair = { original: string; schema: WireTool["schema"] };

/** A provider registration owns the learned repairs; changing its config discards them. */
export function createConfiguredModelStream() {
  const learned = new Map<string, Map<string, Repair>>();
  return function streamConfiguredModel(
    model: Model<Api>, transcript: TranscriptContext, options: SimpleStreamOptions | undefined, input: readonly string[],
  ): AssistantMessageEventStream {
    // Every request of every protocol leaves through here, so this is where history becomes valid.
    const context: TranscriptContext = { ...transcript, messages: pairToolMessages(transcript.messages, (message) => message, (_, message) => message) };
    const modelKey = JSON.stringify([model.provider, model.id, model.api, model.baseUrl]);
    const repairs = learned.get(modelKey) ?? new Map<string, Repair>();
    learned.set(modelKey, repairs);
    const activeRepairs = new Map(repairs);
    const pendingRepairs = new Map<string, Repair>();
    const downgradedInTurn = new Set<string>();
    let lastRejectedTool: string | undefined;
    let sentPayload: unknown;
    let responseStatus: number | undefined;

    function commitVerifiedRepairs(excludeToolName?: string) {
      for (const [name, repair] of pendingRepairs) {
        if (name === excludeToolName) continue;
        repairs.set(name, repair);
        activeRepairs.set(name, repair);
      }
    }

    function attempt() {
      responseStatus = undefined;
      return streamFor(model, context, {
        ...options,
        onResponse: (response, requestModel) => {
          responseStatus = response.status;
          return options?.onResponse?.(response, requestModel);
        },
        onPayload: async (payload, requestModel) => {
          const applyWireFixes = (target: unknown) => {
            for (const entry of wireTools(model.api, target)) {
              // 先在线协议层净化必拒的 UTF-16 surrogate 与语法损坏正则，不触碰本地工具原始定义。
              const sanitized = sanitizeWireSchema(entry.schema);
              if (sanitized !== entry.schema) {
                entry.declaration[entry.key] = sanitized;
                entry.schema = sanitized;
              }
              const candidate = pendingRepairs.get(entry.name) ?? activeRepairs.get(entry.name);
              if (candidate && JSON.stringify(entry.schema) === candidate.original) {
                entry.declaration[entry.key] = candidate.schema;
              }
            }
          };
          applyWireFixes(payload);
          const body = (await options?.onPayload?.(payload, requestModel)) ?? payload;
          if (body !== payload) applyWireFixes(body);
          sentPayload = body;
          return body;
        },
      }, input);
    }

    // Started outside the pump: a request that cannot be built must fail the run, not leave it waiting.
    let current = attempt();
    const output = createAssistantMessageEventStream();
    void (async () => {
      while (true) {
        let started = false;
        let retried = false;
        for await (const event of current) {
          if (!started && event.type === "error" && event.reason === "error" && !options?.signal?.aborted) {
            const fixes = repairRejectedSchemas(event.error.errorMessage ?? "", wireTools(model.api, sentPayload), responseStatus);
            const primary = fixes[0];
            if (primary && lastRejectedTool && primary.tool.name !== lastRejectedTool) {
              // 网关报错已越过上一轮修复的主工具，说明其修复已通过网关校验，立即持久化以免中断后重复重试。
              commitVerifiedRepairs(primary.tool.name);
            }
            if (primary && !downgradedInTurn.has(primary.tool.name)) {
              // 每个工具单轮至多降级一次（严格有界终止，无需硬编码次数上限）；同批次命中相同非法值的工具一并修复。
              let applied = 0;
              for (const fix of fixes) {
                if (downgradedInTurn.has(fix.tool.name)) continue;
                const original = JSON.stringify(fix.tool.schema);
                const prior = activeRepairs.get(fix.tool.name);
                if (prior && JSON.stringify(prior.schema) === original) continue;
                pendingRepairs.set(fix.tool.name, { original, schema: fix.schema });
                downgradedInTurn.add(fix.tool.name);
                applied++;
              }
              if (applied > 0) {
                lastRejectedTool = primary.tool.name;
                try {
                  current = attempt();
                  retried = true;
                  break;
                } catch {
                  output.push(event);
                  return;
                }
              }
            }
          }
          if (!started && event.type !== "error" && pendingRepairs.size) {
            // 流已成功启动（网关已接受全部工具 Schema），立即持久化全部修复，不依赖流完整结束。
            commitVerifiedRepairs();
          }
          started = true;
          sentPayload = undefined;
          output.push(event);
        }
        if (!retried) return;
      }
    })();
    return output;
  };
}
