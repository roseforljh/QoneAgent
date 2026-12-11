import { afterAll, expect, test } from "bun:test";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><body><div contenteditable></div></body>", { url: "https://qone.local" });
const saved = new Map<string, PropertyDescriptor | undefined>();
for (const [key, value] of Object.entries({ window: dom.window, document: dom.window.document, Node: dom.window.Node, Element: dom.window.Element })) {
  saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}
afterAll(() => {
  dom.window.close();
  for (const [key, descriptor] of saved) if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key);
});
const { caretOnEdgeLine } = await import("../src/components/assistant-ui/composer-history");

const rect = (top: number, height = 20) => ({ x: 0, y: top, left: 0, right: 10, width: 10, top, bottom: top + height, height, toJSON: () => ({}) }) as DOMRect;

test("a soft-wrapped single paragraph has a first and a last visual line", () => {
  // One paragraph without "\n", wrapped by width: characters 0-9 on line 1, 10-19 on line 2.
  const root = dom.window.document.querySelector<HTMLElement>("[contenteditable]")!;
  root.textContent = "x".repeat(20);
  const text = root.firstChild!;
  dom.window.Range.prototype.getClientRects = function () {
    return (this.collapsed ? [rect(this.startOffset < 10 ? 0 : 20)] : []) as unknown as DOMRectList;
  };
  dom.window.Range.prototype.getBoundingClientRect = () => rect(0, 40);
  const editor = { getRootElement: () => root };
  const at = (offset: number) => dom.window.getSelection()!.collapse(text, offset);

  at(15);
  expect(caretOnEdgeLine(editor, "first")).toBe(false);
  expect(caretOnEdgeLine(editor, "last")).toBe(true);
  at(3);
  expect(caretOnEdgeLine(editor, "first")).toBe(true);
  expect(caretOnEdgeLine(editor, "last")).toBe(false);
});
