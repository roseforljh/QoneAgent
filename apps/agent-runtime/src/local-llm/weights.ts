import { createWriteStream, statSync } from "node:fs";
import { mkdir, rename, rm, statfs } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { localLlmCatalog, type LocalLlmSpec } from "@qone/protocol";
import { qoneDataDir } from "@qone/shared";
import { runtimeError } from "../runtime-localization.js";
import { sha256File } from "./engine.js";

export const localRoot = () => path.join(qoneDataDir(), "local-llm");
export const weightPath = (model: LocalLlmSpec) => path.join(localRoot(), "models", model.file);
export const installedModels = () => localLlmCatalog.filter(model => statSync(weightPath(model), { throwIfNoEntry: false })?.size === model.bytes);

/** Keep partial data on interruption. Only publish a complete, verified file to the model picker. */
export async function downloadModel(
  model: { file: string; repo: string; revision: string; bytes: number; sha256: string },
  target: string, signal: AbortSignal, progress: (stage: "model" | "verify", received: number) => void,
  fetchImpl = fetch,
) {
  signal.throwIfAborted();
  const part = `${target}.part`;
  await mkdir(path.dirname(target), { recursive: true });
  let received = statSync(part, { throwIfNoEntry: false })?.size ?? 0;
  if (received > model.bytes) received = 0;
  const disk = await statfs(path.dirname(target));
  if (disk.bavail * disk.bsize < model.bytes - received) throw runtimeError("localLlm.space");
  if (received < model.bytes) {
    progress("model", received);
    for (const host of ["huggingface.co", "hf-mirror.com"]) {
      try {
        const response = await fetchImpl(`https://${host}/${model.repo}/resolve/${model.revision}/${model.file}`, {
          headers: received ? { Range: `bytes=${received}-` } : {}, signal,
        });
        if (response.status === 200) received = 0;
        const validRange = response.status === 206 && response.headers.get("content-range") === `bytes ${received}-${model.bytes - 1}/${model.bytes}`;
        if (!response.body || (!validRange && response.status !== 200)) {
          await response.body?.cancel();
          throw new Error(`${host}: HTTP ${response.status}`);
        }
        let last = 0;
        await pipeline(response.body, async function* (chunks) {
          for await (const chunk of chunks) {
            received += chunk.byteLength;
            if (received > model.bytes) throw runtimeError("localLlm.integrity");
            if (Date.now() - last >= 150) { last = Date.now(); progress("model", received); }
            yield chunk;
          }
        }, createWriteStream(part, { flags: received ? "a" : "w" }), { signal });
        if (received !== model.bytes) throw runtimeError("localLlm.incomplete");
        break;
      } catch (error) {
        signal.throwIfAborted();
        if (host !== "huggingface.co" || received >= model.bytes) throw error;
        received = statSync(part, { throwIfNoEntry: false })?.size ?? 0;
      }
    }
  }
  progress("verify", received);
  if (await sha256File(part, signal) !== model.sha256) {
    await rm(part, { force: true });
    throw runtimeError("localLlm.integrity");
  }
  signal.throwIfAborted();
  await rename(part, target);
}
