export type ScrollDirection = "up" | "down" | "left" | "right" | "top" | "bottom";
/** The part of a scroll area that shows only its content, in document coordinates. */
export type ScrollAreaView = { page: boolean; x: number; y: number; width: number; height: number; before: number; after: number };

// Sent to the page as is. Keep it text: the release build renames functions and calls its own helpers inside them, so
// the source of a compiled function does not run in a page.
const PAGE_FUNCTIONS = String.raw`
const rootArea = () => document.scrollingElement || document.documentElement;

// ponytail: does not look inside shadow roots or cross-origin iframes; add when a site needs it.
function findScrollArea(target, horizontal) {
  const root = rootArea();
  const canScroll = (el) => {
    if ((horizontal ? el.scrollWidth - el.clientWidth : el.scrollHeight - el.clientHeight) <= 1) return false;
    const style = getComputedStyle(el);
    const overflow = horizontal ? style.overflowX : style.overflowY;
    return el === root ? overflow !== "hidden" && overflow !== "clip" : /auto|scroll|overlay/.test(overflow);
  };
  if (target) {
    let node;
    try { node = document.querySelector(/^\d+$/.test(target) ? '[data-opencli-ref="' + target + '"]' : target); }
    catch { return { error: "Invalid CSS selector: " + target }; }
    if (!node) return { error: "[not_found] No element matches " + target + ". Call qone_browser_state for current refs." };
    for (let el = node; el; el = el.parentElement) if (canScroll(el)) return { area: el, node };
    return { area: root, node };
  }
  if (canScroll(root)) return { area: root };
  let area = root;
  let best = 0;
  for (const el of document.querySelectorAll("body, body *")) {
    if (el.scrollHeight - el.clientHeight <= 1 && el.scrollWidth - el.clientWidth <= 1) continue;
    if (!canScroll(el)) continue;
    const box = el.getBoundingClientRect();
    const size = Math.max(0, Math.min(innerWidth, box.right) - Math.max(0, box.left)) * Math.max(0, Math.min(innerHeight, box.bottom) - Math.max(0, box.top));
    if (size > best) { best = size; area = el; }
  }
  return { area };
}

// Pixels before and after the visible part. column-reverse chats count from 0 (newest) down to negative values.
function scrollRange(area, horizontal) {
  const visible = horizontal ? area.clientWidth : area.clientHeight;
  const total = horizontal ? area.scrollWidth : area.scrollHeight;
  const position = Math.round(horizontal ? area.scrollLeft : area.scrollTop);
  const reversed = !horizontal && (position < 0 || getComputedStyle(area).flexDirection === "column-reverse");
  const before = Math.max(0, reversed ? total - visible + position : position);
  return { before, after: Math.max(0, total - visible - before), visible, total };
}

// OpenCLI's own scroll only moves the window, so chats, side panels and virtual lists never moved. This one scrolls the
// container around target, or the page's main scroll area, then waits for lazily loaded content and reports what is left.
async function scrollPage(direction, target, amount, quietMs) {
  const horizontal = direction === "left" || direction === "right";
  const { area, node, error } = findScrollArea(target, horizontal);
  if (!area) return { error };
  if (node && !direction) node.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
  const position = () => Math.round(horizontal ? area.scrollLeft : area.scrollTop);
  const from = position();
  if (direction) {
    const step = direction === "top" || direction === "bottom" ? 1e9 : amount || Math.round((horizontal ? area.clientWidth : area.clientHeight) * 0.85);
    const delta = direction === "up" || direction === "top" || direction === "left" ? -step : step;
    area.scrollBy({ [horizontal ? "left" : "top"]: delta, behavior: "instant" });
  }
  const moved = position() - from;

  // Lazy lists append after the scroll event: return once the area is quiet for a moment, at most 2 s.
  await new Promise((resolve) => {
    let quiet = setTimeout(done, quietMs);
    const cap = setTimeout(done, 2000);
    const observer = new MutationObserver(() => { clearTimeout(quiet); quiet = setTimeout(done, quietMs); });
    function done() { clearTimeout(quiet); clearTimeout(cap); observer.disconnect(); resolve(); }
    observer.observe(area, { childList: true, subtree: true });
  });

  const { before, after, visible } = scrollRange(area, horizontal);
  const label = area.getAttribute("aria-label");
  const name = area === rootArea() ? "page" : area.tagName.toLowerCase() + (area.id ? "#" + area.id : "") + (label ? ' "' + label + '"' : "");
  return { scrolled: name, moved, before, after, visible };
}

// Fixed headers, date labels and cookie bars would appear again on every screen of a long screenshot. Sticky elements go
// back into the flow; on a scrolling page, fixed ones stay for the first screen when they sit at its top. "end" puts
// everything back.
function pinPage(stage) {
  if (stage === "end") {
    for (const { el, style } of window.__qonePinned || []) if (style === null) el.removeAttribute("style"); else el.setAttribute("style", style);
    delete window.__qonePinned;
    return {};
  }
  const pinned = window.__qonePinned || (window.__qonePinned = []);
  const change = (el, name, value) => {
    if (!pinned.some((entry) => entry.el === el)) pinned.push({ el, style: el.getAttribute("style") });
    el.style.setProperty(name, value, "important");
  };
  const area = document.querySelector("[data-qone-scroll-area]");
  const page = area === rootArea();
  if (page && stage === "start") change(area, "scrollbar-width", "none");
  for (const el of area.querySelectorAll("*")) {
    const { position } = getComputedStyle(el);
    if (position === "sticky") {
      change(el, "position", "relative");
      change(el, "inset", "auto");
    } else if (page && position === "fixed" && (stage === "next" || el.getBoundingClientRect().top > innerHeight / 3)) {
      change(el, "transition", "none");
      change(el, "opacity", "0");
    }
  }
  if (page) return {};
  // Buttons floating over a chat, such as "jump to newest", are outside its scroll area.
  const box = area.getBoundingClientRect();
  for (let part = 0.04; part < 1; part += 0.08) for (let y = box.top + 8; y < box.bottom; y += 24) {
    let el = document.elementFromPoint(box.left + box.width * part, y);
    if (!el || area.contains(el) || el.contains(area)) continue;
    while (el.parentElement && !el.parentElement.contains(area)) el = el.parentElement;
    change(el, "transition", "none");
    change(el, "opacity", "0");
  }
  return {};
}

async function viewScrollArea(target) {
  const { area, error } = findScrollArea(target, false);
  if (!area) return { error };
  const page = area === rootArea();
  // Items named by target may leave a virtual list while it scrolls; the area itself stays.
  document.querySelector("[data-qone-scroll-area]")?.removeAttribute("data-qone-scroll-area");
  area.setAttribute("data-qone-scroll-area", "");
  if (page) {
    // Images and sections below the fold load only once they have been in view.
    const deadline = Date.now() + 10000;
    for (let y = 0; y < area.scrollHeight && y < 20000 && Date.now() < deadline; y += innerHeight) {
      window.scrollTo({ top: y, behavior: "instant" });
      await new Promise((done) => setTimeout(done, 120));
    }
    window.scrollTo({ top: 0, behavior: "instant" });
    pinPage("start");
    await new Promise((done) => setTimeout(done, 300));
    const { before, after } = scrollRange(area, false);
    return { page, x: 0, y: 0, width: innerWidth, height: innerHeight, before, after };
  }
  pinPage("start");
  const box = area.getBoundingClientRect();
  const left = Math.max(0, box.left + area.clientLeft);
  const right = Math.min(innerWidth, box.left + area.clientLeft + area.clientWidth);
  let top = Math.ceil(Math.max(0, box.top + area.clientTop));
  let bottom = Math.floor(Math.min(innerHeight, box.top + area.clientTop + area.clientHeight));
  // Floating headers and input bars cover the same strip on every screen and would hide content at each seam. They may
  // leave a gap to the edge, so look through the whole outer third instead of stopping at the first free row.
  const clear = (y) => [0.25, 0.5, 0.75].every((part) => area.contains(document.elementFromPoint(left + (right - left) * part, y)));
  const limit = (bottom - top) / 3;
  const [first, last] = [top, bottom];
  for (let y = first + 1; y < first + limit; y += 2) if (!clear(y)) top = y + 2;
  for (let y = last - 1; y > last - limit; y -= 2) if (!clear(y)) bottom = y - 2;
  // Multiples of 4 px stay whole pixels at 125%, 150% and 175% display scaling, so screens join without a seam.
  top += (4 - top % 4) % 4;
  const height = bottom - top - (bottom - top) % 4;
  const { before, after } = scrollRange(area, false);
  return { page, x: left + scrollX, y: top + scrollY, width: right - left, height, before, after };
}
`;

const call = (name: string, ...args: unknown[]) => `(() => { ${PAGE_FUNCTIONS}\nreturn ${name}(${args.map((value) => JSON.stringify(value ?? null)).join(", ")}); })()`;

export function scrollScript(value: { direction?: ScrollDirection; target?: string; amount?: number }, quietMs = 300): string {
  return call("scrollPage", value.direction, value.target, value.amount, quietMs);
}

export function scrollAreaScript(target?: string): string {
  return call("viewScrollArea", target);
}

export function pinPageScript(stage: "next" | "end"): string {
  return call("pinPage", stage);
}
