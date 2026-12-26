import { z } from "zod";
import { localLlmCatalog } from "./local-llm-catalog";

export { localLlmCatalog };
/** Dots cannot occur in IDs generated from user-entered provider names. */
export const LOCAL_LLM_PROVIDER_ID = "qone.local";
export type LocalLlmSpec = (typeof localLlmCatalog)[number];

export const localLlmCommand = z.object({
  type: z.literal("localLlm.manage"), requestId: z.string().min(1), locale: z.enum(["en", "zh-CN"]).optional(),
  action: z.enum(["status", "install", "delete", "cancel", "unload", "select"]),
  restore: z.boolean().optional(),
  modelId: z.string().refine(id => localLlmCatalog.some(model => model.id === id)).optional(),
}).refine(cmd => cmd.modelId || (cmd.action !== "install" && cmd.action !== "delete"));
export type LocalLlmCommand = z.infer<typeof localLlmCommand>;

export interface LocalLlmStatus {
  supported: boolean;
  ramGB: number;
  installed: string[];
  loading?: string;
  running?: string;
  progress?: { modelId: string; stage: "engine" | "model" | "verify"; received: number; total: number };
  error?: string;
}
export type LocalLlmEvent = { type: "localLlm.status"; requestId?: string; status: LocalLlmStatus };
