import fs from "node:fs";
import path from "node:path";
import { getRootDataDir } from "./data-paths";

const MAX_LOG_BYTES = 1024 * 1024;

/** 正式版没有控制台，界面崩溃的原因必须落盘，否则重启后无从排查。 */
export function logCrash(message: string): void {
  console.error("[qone:crash]", message);
  try {
    const dir = path.join(getRootDataDir(), "logs");
    const file = path.join(dir, "ui-crash.log");
    fs.mkdirSync(dir, { recursive: true });
    if ((fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0) > MAX_LOG_BYTES) fs.renameSync(file, `${file}.old`);
    fs.appendFileSync(file, `${new Date().toISOString()} ${message}\n\n`, "utf8");
  } catch (error) {
    console.error("[qone:crash] failed to write log", error);
  }
}
