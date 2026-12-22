import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { qoneDataDir } from "@qone/shared";

const KEEP = 10;
const RECORDING = /^\d+-\d+\.wav$/;
let sequence = 0;

export function voiceRecordingsDir(): string {
  return path.join(qoneDataDir(), "voice", "recordings");
}

/** Keep the last few dictations on this computer, so a bad transcript can be replayed instead of spoken again. */
export async function saveRecording(dir: string, wav: Buffer): Promise<string> {
  await mkdir(dir, { recursive: true });
  const name = `${Date.now()}-${String(sequence++).padStart(6, "0")}.wav`;
  await writeFile(path.join(dir, name), wav);
  const saved = (await readdir(dir)).filter((file) => RECORDING.test(file)).sort();
  await Promise.all(saved.slice(0, -KEEP).map((file) => rm(path.join(dir, file), { force: true })));
  return name;
}
