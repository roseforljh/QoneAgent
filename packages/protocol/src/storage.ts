import { z } from "zod";

/** What Qone keeps on this computer. `browser` is measured by the desktop shell, which owns that cache. */
export const STORAGE_AREAS = ["history", "files", "models", "voice", "browser", "backup", "legacyBrowser"] as const;
export type StorageAreaId = (typeof STORAGE_AREAS)[number];
/** Leftovers no feature reads any more. */
export const REMOVABLE_STORAGE_AREAS = ["backup", "legacyBrowser"] as const;
export type RemovableStorageArea = (typeof REMOVABLE_STORAGE_AREAS)[number];

export type StorageCommand =
  | { type: "storage.get"; requestId: string }
  | { type: "storage.remove"; requestId: string; area: RemovableStorageArea };

export type StorageEvent = {
  type: "storage.state";
  requestId: string;
  areas: Partial<Record<StorageAreaId, number>>;
  /** Bytes each conversation takes in the history, by session id. */
  sessions: Record<string, number>;
};

const request = { requestId: z.string().min(1) };
export const storageCommandSchemas = {
  "storage.get": z.object({ type: z.literal("storage.get"), ...request }),
  "storage.remove": z.object({ type: z.literal("storage.remove"), ...request, area: z.enum(REMOVABLE_STORAGE_AREAS) }),
};
