import { afterAll, expect, spyOn, test } from "bun:test";
import { JSDOM } from "jsdom";
import { act, useEffect } from "react";

const dom = new JSDOM("<!doctype html><body></body>", { url: "https://qone.local" });
const saved = new Map<string, PropertyDescriptor | undefined>();
for (const [key, value] of Object.entries({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement, Element: dom.window.Element, Node: dom.window.Node, IS_REACT_ACT_ENVIRONMENT: true })) {
  saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}
const { createRoot } = await import("react-dom/client");
const { CatchBoundary } = await import("@tanstack/react-router");
const { CrashRecovery } = await import("../src/components/CrashRecovery");
afterAll(() => {
  dom.window.close();
  for (const [key, descriptor] of saved) if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key);
});

test("a one-off render error recovers by itself; a repeated one stops on the error page", async () => {
  let failures = 1;
  let now = 1_000_000;
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  function Page({ tick }: { tick: number }) {
    // React 会自行重试渲染阶段的单次错误；副作用里抛出的才会直接进错误边界。
    useEffect(() => { if (failures > 0) { failures--; throw new Error("boom"); } }, [tick]);
    return <p>chat {tick}</p>;
  }
  const caught: unknown[] = [];
  const host = document.createElement("div");
  const root = createRoot(host, { onCaughtError: (error) => caught.push(error) });
  const render = (tick: number) => act(async () => root.render(
    <CatchBoundary getResetKey={() => "same"} errorComponent={CrashRecovery}><Page tick={tick} /></CatchBoundary>,
  ));
  try {
    await render(1);
    expect(host.textContent).toBe("chat 1");
    expect(caught).toHaveLength(1);

    now += 60_000;
    failures = Infinity;
    await render(2);
    expect(host.querySelector("[role=alert]")?.textContent).toContain("boom");
    expect(host.querySelectorAll("button")).toHaveLength(1);
    expect(caught).toHaveLength(3);
  } finally {
    await act(async () => root.unmount());
    clock.mockRestore();
  }
});
