/** Shared by the page (Electron main process) and the toolbar around it (renderer). */
export type BrowserShortcut = "reload" | "reload-hard" | "back" | "forward" | "address" | "find" | "new-tab" | "close-tab";

interface KeyInput { key: string; control: boolean; meta: boolean; alt: boolean; shift: boolean }

export function browserShortcut({ key, control, meta, alt, shift }: KeyInput, mac: boolean): BrowserShortcut | undefined {
  const name = key.toLowerCase();
  if (name === "f5") return control || shift ? "reload-hard" : "reload";
  if (alt && !control && !meta) return name === "arrowleft" ? "back" : name === "arrowright" ? "forward" : name === "d" ? "address" : undefined;
  if (alt || !(mac ? meta : control)) return undefined;
  if (name === "r") return shift ? "reload-hard" : "reload";
  if (shift) return undefined;
  return name === "l" ? "address" : name === "f" ? "find" : name === "t" ? "new-tab" : name === "w" ? "close-tab" : undefined;
}
