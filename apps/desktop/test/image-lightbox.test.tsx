import { afterAll, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { act } from "react";
import { FITTED_VIEW, moveImage, scaleImage } from "../src/lib/image-view";

const stage = { width: 1000, height: 800 };

test("zooming keeps the image point under the pointer in place", () => {
  const natural = { width: 2000, height: 1600 }, fitted = stage, point = { x: 200, y: -100 };
  const once = scaleImage(FITTED_VIEW, 2, point, natural, fitted, stage);
  const twice = scaleImage(once, 3, point, natural, fitted, stage);
  for (const view of [once, twice]) {
    expect((point.x - view.x) / view.scale).toBeCloseTo(200);
    expect((point.y - view.y) / view.scale).toBeCloseTo(-100);
  }
  expect(scaleImage(twice, 1, point, natural, fitted, stage)).toEqual(FITTED_VIEW);
});

test("a long screenshot can be enlarged past its actual size, and never leaves the stage", () => {
  const natural = { width: 1356, height: 6336 }, fitted = { width: 171, height: 800 };
  const view = scaleImage(FITTED_VIEW, 100, { x: 0, y: 0 }, natural, fitted, stage);
  expect(view.scale * fitted.width).toBeGreaterThan(natural.width);
  expect(moveImage(view, 0, 1e9, fitted, stage).y).toBeCloseTo((fitted.height * view.scale - stage.height) / 2);
  expect(scaleImage(FITTED_VIEW, 0.01, { x: 50, y: 50 }, natural, fitted, stage)).toEqual({ x: 0, y: 0, scale: 0.5 });
});

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true, url: "https://qone.local" });
const saved = new Map<string, PropertyDescriptor | undefined>();
for (const [key, value] of Object.entries({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement, Element: dom.window.Element, Node: dom.window.Node, Event: dom.window.Event,
  MutationObserver: dom.window.MutationObserver, getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window), cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
  IS_REACT_ACT_ENVIRONMENT: true })) {
  saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}
// jsdom has no layout: a 1000x800 stage showing a fitted 1000x800 image.
const size = (name: string, value: number) => Object.defineProperty(dom.window.HTMLElement.prototype, name, { configurable: true, get: () => value });
size("offsetWidth", 1000); size("offsetHeight", 800); size("clientWidth", 1000); size("clientHeight", 800);
Object.defineProperty(dom.window.HTMLImageElement.prototype, "naturalWidth", { configurable: true, get: () => 2000 });
Object.defineProperty(dom.window.HTMLImageElement.prototype, "naturalHeight", { configurable: true, get: () => 1600 });
dom.window.HTMLElement.prototype.getBoundingClientRect = () => ({ x: 0, y: 0, left: 0, top: 0, right: 1000, bottom: 800, width: 1000, height: 800, toJSON: () => ({}) });
dom.window.HTMLElement.prototype.setPointerCapture = () => undefined;
const { createRoot } = await import("react-dom/client");
const { ImageLightbox } = await import("../src/components/assistant-ui/elements/image");

afterAll(() => {
  for (const [key, descriptor] of saved) descriptor ? Object.defineProperty(globalThis, key, descriptor) : Reflect.deleteProperty(globalThis, key);
});

test("the preview zooms with the wheel, drags when enlarged, and resets on double click", async () => {
  let outerWheels = 0, closed = 0;
  const host = dom.window.document.body.appendChild(dom.window.document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(<div onWheel={() => { outerWheels++; }}><ImageLightbox src="data:image/png;base64,AA==" alt="x" onClose={() => { closed++; }} /></div>));
  const image = dom.window.document.querySelector<HTMLImageElement>("[data-slot=image-zoom-content]")!;
  const fire = (type: string, init: object) => act(async () => { image.dispatchEvent(new dom.window.WheelEvent(type, { bubbles: true, cancelable: true, ...init })); });
  const pointer = (type: string, clientX: number, clientY: number) => act(async () => {
    image.dispatchEvent(new dom.window.MouseEvent(type, { bubbles: true, button: 0, clientX, clientY }));
  });
  const scale = () => Number(image.style.transform.match(/scale\(([\d.]+)\)/)![1]);

  await fire("wheel", { deltaY: -300, clientX: 500, clientY: 400 });
  expect(scale()).toBeCloseTo(Math.exp(0.6));
  await pointer("pointerdown", 500, 400);
  await pointer("pointermove", 540, 370);
  await pointer("pointerup", 540, 370);
  await pointer("click", 540, 370);
  expect(image.style.transform).toContain("translate(40px, -30px)");
  await pointer("dblclick", 500, 400);
  expect(image.style.transform).toMatch(/^translate\(0px(, 0px)?\) scale\(1\)$/);
  await pointer("dblclick", 500, 400);
  expect(scale()).toBe(2);
  await fire("wheel", { deltaY: 5000, clientX: 500, clientY: 400 });
  expect(scale()).toBe(0.5);
  expect({ outerWheels, closed }).toEqual({ outerWheels: 0, closed: 0 });
  await act(async () => root.unmount());
});
