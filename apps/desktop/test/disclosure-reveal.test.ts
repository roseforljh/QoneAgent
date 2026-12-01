import { afterAll, beforeAll, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { bindScrollRegion, COLLAPSE_ANIMATING_ATTR, openingDisclosure } from "../src/lib/scroll-region";

const dom = new JSDOM(`<!doctype html><div id="thread">
  <div data-slot="collapsible" id="group"><div class="q-disclosure-sticky" id="group-header"></div>
    <div data-scroll-region id="region"><div id="region-content">
      <div data-slot="collapsible"><div class="q-disclosure-sticky" id="header"><button id="trigger" aria-controls="panel" aria-expanded="false"><span id="label"></span></button></div>
        <div id="panel"></div></div>
      <div id="after"></div>
    </div></div>
  </div></div>`);
const view = dom.window;
const doc = view.document;
const saved = new Map<string, unknown>();
let resize: (() => void) | undefined;

beforeAll(() => {
  const globals: Record<string, unknown> = {
    Element: view.Element,
    getComputedStyle: view.getComputedStyle.bind(view),
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    ResizeObserver: class { constructor(cb: () => void) { resize = cb; } observe() {} disconnect() {} },
  };
  for (const [name, value] of Object.entries(globals)) {
    saved.set(name, (globalThis as Record<string, unknown>)[name]);
    (globalThis as Record<string, unknown>)[name] = value;
  }
});
afterAll(() => { for (const [name, value] of saved) (globalThis as Record<string, unknown>)[name] = value; });

const rect = (id: string, top: () => number, bottom: () => number) => {
  doc.getElementById(id)!.getBoundingClientRect = () => ({ top: top(), bottom: bottom() }) as DOMRect;
};

test("a nested disclosure is revealed through its region's owning header at the thread level", () => {
  const thread = doc.getElementById("thread")!;
  const target = openingDisclosure(doc.getElementById("label"), thread)!;
  expect(target.header.id).toBe("group-header");
  expect(target.panel.id).toBe("region");
  expect(target.source.id).toBe("panel");
  expect(openingDisclosure(doc.getElementById("label"), doc.getElementById("region")!)!.header.id).toBe("header");
});

test("an opened disclosure grows downward instead of following the streaming tail", () => {
  const region = doc.getElementById("region")!;
  const panel = doc.getElementById("panel")!;
  let scrollTop = 500;
  let panelHeight = 0;
  Object.defineProperty(region, "scrollTop", { configurable: true, get: () => scrollTop, set: (v: number) => { scrollTop = v; } });
  Object.defineProperty(region, "clientHeight", { configurable: true, value: 300 });
  Object.defineProperty(region, "scrollHeight", { configurable: true, get: () => 800 + panelHeight });
  region.scrollTo = ((options: ScrollToOptions) => { scrollTop = options.top ?? scrollTop; }) as typeof region.scrollTo;
  // Region viewport spans 0..300; the header sits 200px down, its panel follows it.
  rect("region", () => 0, () => 300);
  rect("header", () => 700 - scrollTop, () => 720 - scrollTop);
  rect("panel", () => 720 - scrollTop, () => 720 + panelHeight - scrollTop);

  const dispose = bindScrollRegion(region, doc.getElementById("region-content")!, { autoFollow: () => true, onEdgesChange: () => {} });
  doc.getElementById("label")!.dispatchEvent(new view.MouseEvent("click", { bubbles: true }));
  panel.setAttribute(COLLAPSE_ANIMATING_ATTR, "");
  panelHeight = 400;
  resize?.();
  // Revealing the panel would need 520px, but the header only has 200px of room.
  expect(scrollTop).toBe(700);
  panel.removeAttribute(COLLAPSE_ANIMATING_ATTR);
  resize?.();
  expect(scrollTop).toBe(700);
  // Later growth does not snap the reader away from the opened panel.
  resize?.();
  expect(scrollTop).toBe(700);
  dispose();
});
