import { readdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import { databaseFile, sessionStorageBytes, type Db } from "@qone/database";
import type { RemovableStorageArea, StorageEvent } from "@qone/protocol";
import { qoneDataDir, qoneProjectsDir, qoneWebviewDir } from "@qone/shared";

/** Copy of the history from before it was first compressed. */
export const historyBackupFile = (db: Db) => path.join(path.dirname(databaseFile(db)), "qone-backup.db");
/** Profile of the WebView2 shell used before Electron; nothing reads it now. */
const legacyBrowserDir = () => path.join(qoneWebviewDir(), "EBWebView");

async function bytesOf(target: string): Promise<number> {
  const info = await stat(target).catch(() => undefined);
  if (!info) return 0;
  if (!info.isDirectory()) return info.size;
  let total = 0;
  // One folder at a time: the browser profile alone has thousands of files.
  for (const entry of await readdir(target, { withFileTypes: true }).catch(() => [])) {
    const child = path.join(target, entry.name);
    if (entry.isDirectory()) total += await bytesOf(child);
    else if (entry.isFile()) total += (await stat(child).catch(() => undefined))?.size ?? 0;
  }
  return total;
}

export async function storageState(db: Db): Promise<Omit<StorageEvent, "type" | "requestId">> {
  const history = databaseFile(db);
  const [main, wal, files, models, voice, backup, legacyBrowser] = await Promise.all([
    history, `${history}-wal`, qoneProjectsDir(), path.join(qoneDataDir(), "local-llm"), path.join(qoneDataDir(), "voice"),
    historyBackupFile(db), legacyBrowserDir(),
  ].map(bytesOf)) as [number, number, number, number, number, number, number];
  return { areas: { history: main + wal, files, models, voice, backup, legacyBrowser }, sessions: await sessionStorageBytes(db) };
}

export async function removeStorageArea(db: Db, area: RemovableStorageArea): Promise<void> {
  await rm(area === "backup" ? historyBackupFile(db) : legacyBrowserDir(), { recursive: true, force: true, maxRetries: 3 });
}
