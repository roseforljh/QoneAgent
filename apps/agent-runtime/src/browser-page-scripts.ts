export type ScrollDirection = "up" | "down" | "left" | "right" | "top" | "bottom";
/** The part of a scroll area that shows only its content, in document coordinates. */
export type ScrollAreaView = { page: boolean; x: number; y: number; width: number; height: number; before: number; after: number };

// These functions run in the page: they are sent as source text and may only use each other and browser globals.

/** ponytail: does not look inside shadow roots or cross-origin iframes; add when a site needs it. */
function findScrollArea(target: string | null, horizontal: boolean): { area?: HTMLElement; node?: HTMLElement; error?: string } {
  const root = (document.scrollingElement ?? document.documentElement) as HTMLElement;
  const canScroll = (el: HTMLElement) => {
    if ((horizontal ? el.scrollWidth - el.clientWidth : el.scrollHeight - el.clientHeight) <= 1) return false;
    const style = getComputedStyle(el);
    const overflow = horizontal ? style.overflowX : style.overflowY;
    return el === root ? overflow !== "hidden" && overflow !== "clip" : /auto|scroll|overlay/.test(overflow);
  };
  if (target) {
    let node: HTMLElement | null;
    try { node = document.querySelector(/^\d+$/.test(target) ? `[data-opencli-ref="${target}"]` : target); }
    catch { return { error: `Invalid CSS selector: ${target}` }; }
    if (!node) return { error: `[not_found] No element matches ${target}. Call qone_browser_state for current refs.` };
    for (let el: HTMLElement | null = node; el; el = el.parentElement) if (canScroll(el)) return { area: el, node };
    return { area: root, node };
  }
  if (canScroll(root)) return { area: root };
  let area = root;
  let best = 0;
  for (const el of document.querySelectorAll<HTMLElement>("body, body *")) {
    if (el.scrollHeight - el.clientHeight <= 1 && el.scrollWidth - el.clientWidth <= 1) continue;
    if (!canScroll(el)) continue;
    const box = el.getBoundingClientRect();
    const size = Math.max(0, Math.min(innerWidth, box.right) - Math.max(0, box.left)) * Math.max(0, Math.min(innerHeight, box.bottom) - Math.max(0, box.top));
    if (size > best) { best = size; area = el; }
  }
  return { area };
}

/** Pixels before and after the visible part. column-reverse chats count from 0 (newest) down to negative values. */
function scrollRange(area: HTMLElement, horizontal: boolean) {
  const visible = horizontal ? area.clientWidth : area.clientHeight;
  const total = horizontal ? area.scrollWidth : area.scrollHeight;
  const position = Math.round(horizontal ? area.scrollLeft : area.scrollTop);
  const reversed = !horizontal && (position < 0 || getComputedStyle(area).flexDirection === "column-reverse");
  const before = Math.max(0, reversed ? total - visible + position : position);
  return { before, after: Math.max(0, total - visible - before), visible, total };
}

/**
 * OpenCLI's own scroll only moves the window, so chats, side panels and virtual lists never moved. This one scrolls the
 * container around `target`, or the page's main scroll area, then waits for lazily loaded content and reports what is left.
 */
async function scrollPage(direction: ScrollDirection | null, target: string | null, amount: number | null, quietMs: number | null) {
  const horizontal = direction === "left" || direction === "right";
  const { area, node, error } = findScrollArea(target, horizontal);
  if (!area) return { error };
  if (node && !direction) node.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
  const position = () => Math.round(horizontal ? area.scrollLeft : area.scrollTop);
  const from = position();
  if (direction) {
    const step = direction === "top" || direction === "bottom" ? 1e9 : amount ?? Math.round((horizontal ? area.clientWidth : area.clientHeight) * 0.85);
    const delta = direction === "up" || direction === "top" || direction === "left" ? -step : step;
    area.scrollBy({ [horizontal ? "left" : "top"]: delta, behavior: "instant" });
  }
  const moved = position() - from;

  // Lazy lists append after the scroll event: return once the area is quiet for a moment, at most 2 s.
  await new Promise<void>((resolve) => {
    let quiet = setTimeout(done, quietMs ?? 300);
    const cap = setTimeout(done, 2_000);
    const observer = new MutationObserver(() => { clearTimeout(quiet); quiet = setTimeout(done, quietMs ?? 300); });
    function done() { clearTimeout(quiet); clearTimeout(cap); observer.disconnect(); resolve(); }
    observer.observe(area, { childList: true, subtree: true });
  });

  const { before, after, visible } = scrollRange(area, horizontal);
  const label = area.getAttribute("aria-label");
  const name = area === (document.scrollingElement ?? document.documentElement) ? "page" : `${area.tagName.toLowerCase()}${area.id ? `#${area.id}` : ""}${label ? ` "${label}"` : ""}`;
  return { scrolled: name, moved, before, after, visible };
}

type Pinned = Window & { __qonePinned?: { el: HTMLElement; style: string | null }[] };

/**
 * Fixed headers, chat bubbles and cookie bars would appear again on every screen of a long screenshot. Sticky elements go
 * back into the flow; fixed ones stay for the first screen when they sit at its top. "end" puts everything back.
 */
function pinPage(stage: "start" | "next" | "end") {
  const store = window as Pinned;
  if (stage === "end") {
    for (const { el, style } of store.__qonePinned ?? []) if (style === null) el.removeAttribute("style"); else el.setAttribute("style", style);
    delete store.__qonePinned;
    return {};
  }
  const pinned = store.__qonePinned ??= [];
  const change = (el: HTMLElement, name: string, value: string) => {
    if (!pinned.some((entry) => entry.el === el)) pinned.push({ el, style: el.getAttribute("style") });
    el.style.setProperty(name, value, "important");
  };
  if (stage === "start") change(document.documentElement, "scrollbar-width", "none");
  for (const el of document.querySelectorAll<HTMLElement>("body *")) {
    const { position } = getComputedStyle(el);
    if (position === "sticky") {
      change(el, "position", "relative");
      change(el, "inset", "auto");
    } else if (position === "fixed" && (stage === "next" || el.getBoundingClientRect().top > innerHeight / 3)) {
      change(el, "transition", "none");
      change(el, "opacity", "0");
    }
  }
  return {};
}

async function viewScrollArea(target: string | null) {
  const { area, error } = findScrollArea(target, false);
  if (!area) return { error };
  const page = area === (document.scrollingElement ?? document.documentElement);
  // Items named by target may leave a virtual list while it scrolls; the area itself stays.
  document.querySelector("[data-qone-scroll-area]")?.removeAttribute("data-qone-scroll-area");
  area.setAttribute("data-qone-scroll-area", "");
  // Multiples of 4 px stay whole pixels at 125%, 150% and 175% display scaling, so screens join without a seam.
  const whole = (height: number) => height - height % 4;
  if (page) {
    // Images and sections below the fold load only once they have been in view.
    const deadline = Date.now() + 10_000;
    for (let y = 0; y < area.scrollHeight && y < 20_000 && Date.now() < deadline; y += innerHeight) {
      window.scrollTo({ top: y, behavior: "instant" });
      await new Promise((done) => setTimeout(done, 120));
    }
    window.scrollTo({ top: 0, behavior: "instant" });
    pinPage("start");
    await new Promise((done) => setTimeout(done, 300));
    const { before, after } = scrollRange(area, false);
    return { page, x: 0, y: 0, width: innerWidth, height: innerHeight, before, after };
  }
  const box = area.getBoundingClientRect();
  const left = Math.max(0, box.left + area.clientLeft);
  const right = Math.min(innerWidth, box.left + area.clientLeft + area.clientWidth);
  let top = Math.ceil(Math.max(0, box.top + area.clientTop));
  let bottom = Math.floor(Math.min(innerHeight, box.top + area.clientTop + area.clientHeight));
  // Floating headers and input bars cover the same strip on every screen and would hide content at each seam.
  const clear = (y: number) => [0.25, 0.5, 0.75].every((part) => area.contains(document.elementFromPoint(left + (right - left) * part, y)));
  const limit = (bottom - top) / 3;
  const [first, last] = [top, bottom];
  while (top - first < limit && !clear(top + 1)) top += 2;
  while (last - bottom < limit && !clear(bottom - 1)) bottom -= 2;
  top += (4 - top % 4) % 4;
  const { before, after } = scrollRange(area, false);
  return { page, x: left + scrollX, y: top + scrollY, width: right - left, height: whole(bottom - top), before, after };
}

const call = (entry: (...args: never[]) => unknown, ...args: unknown[]) =>
  `(() => { ${[...new Set<unknown>([findScrollArea, scrollRange, pinPage, entry])].map(String).join("\n")}\nreturn ${entry.name}(${args.map((value) => JSON.stringify(value ?? null)).join(", ")}); })()`;

export function scrollScript(value: { direction?: ScrollDirection; target?: string; amount?: number }, quietMs?: number): string {
  return call(scrollPage, value.direction, value.target, value.amount, quietMs);
}

export function scrollAreaScript(target?: string): string {
  return call(viewScrollArea, target);
}

export function pinPageScript(stage: "next" | "end"): string {
  return call(pinPage, stage);
}
