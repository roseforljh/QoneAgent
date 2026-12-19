import { afterAll, expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import { act } from "react";
import type { RuntimeCommand, RuntimeEvent, SkillInfo } from "@qone/protocol";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://qone.local", pretendToBeVisual: true });
const names = ["window", "document", "HTMLElement", "HTMLInputElement", "Element", "Node", "NodeFilter", "CustomEvent", "MutationObserver", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "IS_REACT_ACT_ENVIRONMENT"] as const;
const saved = new Map(names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
for (const name of names) {
  const value = name === "window" ? dom.window : name === "IS_REACT_ACT_ENVIRONMENT" ? true : (dom.window as unknown as Record<string, unknown>)[name];
  Object.defineProperty(globalThis, name, { configurable: true, value: typeof value === "function" && name[0] === name[0]!.toLowerCase() ? (value as (...args: unknown[]) => unknown).bind(dom.window) : value });
}
Object.assign(dom.window, { electronBridge: { invoke: async () => undefined, listen: async () => () => {}, convertFileSrc: (p: string) => p } });
dom.window.localStorage.setItem("qone-general-settings", JSON.stringify({ language: "zh-CN" }));

let onRuntimeEvent: ((event: { payload: string }) => void) | undefined;
const sent: RuntimeCommand[] = [];
const originalBridge = { ...await import("../src/lib/desktop-bridge") };
mock.module("../src/lib/desktop-bridge", () => ({
  ...originalBridge,
  invoke: async (name: string, args?: { cmd: string }) => { if (name === "runtime_send" && args) sent.push(JSON.parse(args.cmd)); },
  listen: async (_name: string, callback: typeof onRuntimeEvent) => { onRuntimeEvent = callback; return () => {}; },
}));
const { createRoot } = await import("react-dom/client");
const { initBridge, useStore } = await import("../src/store");
const { SkillCard } = await import("../src/components/settings/SkillCard");
const { SkillsSection } = await import("../src/components/settings/SkillsSection");
const { translateCurrent: t } = await import("../src/localization");
initBridge();
await Promise.resolve();
const originalState = useStore.getState();
const emit = (event: RuntimeEvent) => onRuntimeEvent?.({ payload: JSON.stringify(event) });
const skill: SkillInfo = { id: "browser-use", name: "browser-use", description: "Browser", path: "C:/Qone/skills/installed/browser-use/SKILL.md", dependencies: { missing: ["browser-use"], command: "uv tool install browser-use" } };
const failed: SkillInfo = { ...skill, dependencies: { ...skill.dependencies!, error: "uv tool install browser-use failed: network" } };

afterAll(() => {
  useStore.setState(originalState, true);
  dom.window.close();
  for (const [name, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  }
});

async function mounted(node: React.ReactNode, run: (host: HTMLElement) => Promise<void>) {
  const host = dom.window.document.createElement("div");
  dom.window.document.body.append(host);
  const root = createRoot(host);
  try { await act(async () => root.render(node)); await run(host); }
  finally { await act(async () => root.unmount()); host.remove(); }
}
const button = (host: HTMLElement, label: string) => [...host.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent === label);

test("a missing CLI offers one install button; a failed install also offers Ask AI with the full context", async () => {
  useStore.setState({ connected: true, skills: [skill] });
  const prompts: string[] = [];
  function Card() { return <SkillCard skill={useStore((state) => state.skills)[0]!} onAskAi={(prompt) => { prompts.push(prompt); return true; }} />; }
  await mounted(<Card />, async (host) => {
    expect(host.textContent).toContain(t("skills.deps.missing", { bins: "browser-use" }));
    expect(button(host, t("skills.deps.askAi"))).toBeUndefined();
    const before = sent.length;
    await act(async () => button(host, t("skills.deps.install"))!.click());
    const command = sent.slice(before).find((item) => item.type === "skills.dependencies.install");
    expect(command).toMatchObject({ skillId: "browser-use" });
    expect(host.textContent).toContain(t("skills.deps.installing", { bins: "browser-use" }));
    expect(button(host, t("skills.deps.install"))).toBeUndefined();
    await act(async () => emit({ type: "skills.dependencies.changed", requestId: command!.requestId, skill: failed }));
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("uv tool install browser-use failed: network");
    await act(async () => button(host, t("skills.deps.askAi"))!.click());
    expect(prompts).toHaveLength(1);
    for (const part of ["browser-use", "uv tool install browser-use", "failed: network", skill.path]) expect(prompts[0]).toContain(part);
    // Installed: the hint disappears.
    await act(async () => emit({ type: "skills.list", skills: [{ ...skill, dependencies: undefined }] }));
    expect(host.querySelector(".settings-skill-deps")).toBeNull();
  });
});

test("Ask AI from settings starts a new chat in the current project with the prompt and closes settings", async () => {
  useStore.setState({ connected: true, skills: [failed], workspaces: [{ id: "w1", name: "w", path: "C:/w" }] as never, currentWorkspaceId: "w1", currentSessionId: undefined, creatingSession: false });
  let closed = 0;
  await mounted(<SkillsSection onClose={() => { closed++; }} />, async (host) => {
    const before = sent.length;
    await act(async () => button(host, t("skills.deps.askAi"))!.click());
    expect(sent.slice(before).find((item) => item.type === "session.create")).toMatchObject({ workspaceId: "w1" });
    expect(useStore.getState().pendingMessage).toContain("failed: network");
    expect(closed).toBe(1);
  });
});
