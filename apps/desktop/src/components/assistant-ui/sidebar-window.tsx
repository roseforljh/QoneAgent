import { defaultRangeExtractor, observeElementOffset, useVirtualizer } from "@tanstack/react-virtual";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { RECENT_SIDEBAR_SESSION_LIMIT } from "../../lib/sidebar-sessions";
import { freshLocateTarget, useSidebarLocate } from "../../lib/sidebar-locate";

// Keep short lists in normal flow (including the 50-row static popover).
export const SIDEBAR_WINDOW_THRESHOLD = 50;

interface SidebarWindowProps {
  count: number;
  itemKey: (index: number) => string;
  children: (index: number) => ReactNode;
  popover?: boolean;
  /** Project rows can contain a whole expanded list, unlike fixed-height chats. */
  measure?: boolean;
}

/** Share the existing scrollport, including when other sections above this list resize. */
export function SidebarWindow({ count, itemKey, children, popover, measure }: SidebarWindowProps) {
  const container = useRef<HTMLDivElement>(null);
  const scroller = useRef<HTMLElement | null>(null);
  const [margin, setMargin] = useState(0);
  const [held, setHeld] = useState<{ key: string; index: number }>();
  // The drag controller requires its source to stay connected. Keep the last
  // interacted row (also inline editors and popover anchors), even after a move.
  const heldIndex = useMemo(() => {
    if (!held) return -1;
    if (held.index < count && itemKey(held.index) === held.key) return held.index;
    for (let i = 0; i < count; i++) if (itemKey(i) === held.key) return i;
    return -1;
  }, [count, itemKey, held]);

  useLayoutEffect(() => {
    const list = container.current!;
    const viewport = list.closest<HTMLElement>(".overflow-y-auto, .q-project-popover-list");
    scroller.current = viewport;
    if (!viewport || popover) return;
    const update = () => setMargin(Math.round(list.getBoundingClientRect().top - viewport.getBoundingClientRect().top + viewport.scrollTop));
    update();
    const observer = new ResizeObserver(update);
    // Section expansion changes our offset without resizing the viewport.
    observer.observe(viewport.firstElementChild!);
    return () => observer.disconnect();
  }, [popover]);

  // Match the h-[30px] rows with gap-0.5 and the popover's 36px buttons.
  const height = popover ? 36 : 30;
  const virtualizer = useVirtualizer({
    count,
    getScrollElement: () => scroller.current,
    // Reserve the full height on the first render. When expanding further down
    // a shared scrollport, adopt its offset instead of resetting it to zero.
    initialRect: { width: 0, height: height * RECENT_SIDEBAR_SESSION_LIMIT },
    observeElementOffset(instance, notify) {
      notify(instance.scrollElement!.scrollTop, false);
      return observeElementOffset(instance, notify);
    },
    scrollMargin: margin,
    estimateSize: () => height,
    gap: popover ? 0 : 2,
    getItemKey: itemKey,
    rangeExtractor: (range) => {
      const indices = defaultRangeExtractor(range);
      if (heldIndex >= 0 && !indices.includes(heldIndex)) {
        if (heldIndex < range.startIndex) indices.unshift(heldIndex);
        else indices.push(heldIndex);
      }
      return indices;
    },
  });
  // A located chat may sit outside the rendered window; bring its row (or its project) into range first.
  const locateTarget = useSidebarLocate((s) => s.target);
  useEffect(() => {
    if (popover || !freshLocateTarget(locateTarget)) return;
    const keys = [locateTarget.sessionId, `session:${locateTarget.sessionId}`, locateTarget.workspaceId && `workspace:${locateTarget.workspaceId}`];
    for (const key of keys) {
      if (!key) continue;
      for (let index = 0; index < count; index++) {
        if (itemKey(index) === key) { virtualizer.scrollToIndex(index, { align: "center" }); return; }
      }
    }
  }, [locateTarget]);
  return <div ref={container} className="relative shrink-0" style={{ height: virtualizer.getTotalSize() }}>
    {virtualizer.getVirtualItems().map(({ key, index, start }) => {
      const hold = () => setHeld((previous) => previous?.key === key ? previous : { key: String(key), index });
      return <div key={key} data-index={index} ref={measure ? virtualizer.measureElement : undefined}
        onFocusCapture={hold} onPointerDownCapture={hold}
        className="absolute inset-x-0" style={{ top: start - margin }}>
        {children(index)}
      </div>;
    })}
  </div>;
}
