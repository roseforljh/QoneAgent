import { readdir, realpath, rename, rm, stat, statfs } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { backupDatabase, databaseFile, isHistoryPacked, packHistory, purgeDeletedSessions, releaseFreePages, type Db } from "@qone/database";
import { createLogger, qoneTemporaryDir } from "@qone/shared";
import { historyBackupFile } from "./storage-overview.js";

const log = createLogger("leftovers");
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** Small histories are converted value by value without a copy of the whole file. */
const BACKUP_MIN_BYTES = 64 * 1024 * 1024;
/** Folders made with `mkdtemp("qone-<purpose>-")`. Their owner deletes them, unless Qone was stopped first. */
const WORK_FOLDER = /^qone-[a-z-]+-[A-Za-z0-9]{6}$/;

/**
 * Removes old files that belong to no conversation: work folders of interrupted
 * tasks, output of work outside conversations, and downloaded app updates.
 * Conversation files live in the conversation's folder and go with it.
 */
export async function removeOldTemporaryFiles(delivered: readonly string[], options: { temp?: string; qoneTemp?: string; now?: number } = {}): Promise<number> {
  const qoneTemp = await realpath(options.qoneTemp ?? qoneTemporaryDir());
  const oldest = (options.now ?? Date.now()) - MAX_AGE_MS;
  const places: { directory: string; owns: (name: string) => boolean }[] = [
    { directory: qoneTemp, owns: (name) => WORK_FOLDER.test(name) },
    { directory: path.join(qoneTemp, "tool-output"), owns: () => true },
    { directory: path.join(options.temp ?? tmpdir(), "qone-updates"), owns: () => true },
  ];
  let removed = 0;
  for (const { directory, owns } of places) {
    for (const name of await readdir(directory).catch(() => [])) {
      if (!owns(name)) continue;
      const target = path.join(directory, name);
      if (delivered.some((file) => file === target || file.startsWith(target + path.sep))) continue;
      try {
        if ((await stat(target)).mtimeMs >= oldest) continue;
        await rm(target, { recursive: true, force: true });
        removed++;
      } catch { /* Still in use; the next start tries again. */ }
    }
  }
  return removed;
}

/**
 * Compresses the history of earlier versions, once. A copy of the original is
 * kept next to it for a week. Without room for that copy the conversion still
 * runs: every value is compared with its original before it is replaced.
 */
async function convertHistory(db: Db): Promise<void> {
  if (isHistoryPacked(db)) return;
  const file = databaseFile(db), copy = historyBackupFile(db);
  const { size } = await stat(file);
  const disk = await statfs(path.dirname(file));
  if (size >= BACKUP_MIN_BYTES && disk.bavail * disk.bsize > size * 2 && !await stat(copy).catch(() => undefined)) {
    const unfinished = `${copy}.part`;
    await rm(unfinished, { force: true });
    await backupDatabase(db, unfinished);
    await rename(unfinished, copy);
  }
  const result = await packHistory(db, () => new Promise((resolve) => setTimeout(resolve, 5)));
  log.info("history compressed", result);
}

/** Runs once per start, after the first screen and the integrations are ready. */
export async function cleanUpLeftovers(db: Db): Promise<void> {
  try {
    const records = purgeDeletedSessions(db);
    const delivered = (db.$client.prepare("SELECT path FROM artifacts").all() as { path: string }[]).map((row) => row.path);
    const files = await removeOldTemporaryFiles(delivered);
    const backup = historyBackupFile(db);
    if (Date.now() - (await stat(backup).catch(() => undefined))?.mtimeMs! > MAX_AGE_MS) await rm(backup, { force: true });
    await convertHistory(db);
    const bytes = await releaseFreePages(db);
    if (records || files || bytes) log.info("leftovers removed", { records, files, releasedBytes: bytes });
  } catch (error) {
    log.warn("leftover cleanup failed", { err: String(error) });
  }
}
