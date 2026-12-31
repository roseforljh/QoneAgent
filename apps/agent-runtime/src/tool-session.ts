import { AsyncLocalStorage } from "node:async_hooks";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { qoneTemporaryDir } from "@qone/shared";

const toolSession = new AsyncLocalStorage<string | undefined>();
let sessionDirectory: ((sessionId: string) => string | undefined) | undefined;

/** The conversation whose agent made the current tool call; nested calls (codemode) inherit it. */
export function withToolSession<T>(sessionId: string | undefined, work: () => T): T {
  return toolSession.run(sessionId, work);
}

export function currentToolSession(): string | undefined {
  return toolSession.getStore();
}

/** Where full command output for work outside any conversation goes. */
export const looseOutputDirectory = () => path.join(qoneTemporaryDir(), "tool-output");

/**
 * Where tools save output the model may read again later. It is inside the
 * conversation's own folder (subagents share their parent's), so these files
 * live exactly as long as the conversation.
 */
export function toolOutputDirectory(): string {
  const owner = currentToolSession()?.split("::", 1)[0];
  const folder = owner && sessionDirectory?.(owner);
  const directory = folder ? path.join(folder, "outputs") : looseOutputDirectory();
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  return directory;
}

/** Also serves Pi's own output files, through Qone's patch of its output-files.js. */
export function keepToolOutputWithSessions(resolve: (sessionId: string) => string | undefined): void {
  sessionDirectory = resolve;
  Object.assign(globalThis, { [Symbol.for("qone.toolOutputDirectory")]: toolOutputDirectory });
}
