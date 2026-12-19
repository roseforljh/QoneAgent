import { useLayoutEffect, useRef, useState, type CSSProperties, type FC, type ReactNode } from "react";

interface SidebarSessionTitleProps {
  children: ReactNode;
  title: string;
}

export const SidebarSessionTitle: FC<SidebarSessionTitleProps> = ({ children, title }) => {
  const viewportRef = useRef<HTMLSpanElement>(null);
  const contentRef = useRef<HTMLSpanElement>(null);
  const [overflow, setOverflow] = useState({ distance: 0, duration: 0 });

  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    const content = contentRef.current;
    if (!viewport || !content) return;
    // ResizeObserver delivers initial sizes and font changes after layout. Avoid forcing layout per row.
    let viewportWidth = 0, contentWidth = 0;
    const observer = new ResizeObserver(entries => {
      for (const entry of entries) {
        if (entry.target === viewport) viewportWidth = entry.contentRect.width;
        else contentWidth = entry.contentRect.width;
      }
      const distance = viewportWidth ? Math.max(0, contentWidth - viewportWidth) : 0;
      const fontSize = distance ? Number.parseFloat(getComputedStyle(content).fontSize) : 0;
      const duration = fontSize > 0 ? distance / (fontSize * 2) : 0;
      setOverflow((previous) => previous.distance === distance && previous.duration === duration
        ? previous : { distance, duration });
    });
    observer.observe(viewport);
    observer.observe(content);
    return () => observer.disconnect();
  }, [title]);

  const style = {
    "--q-sidebar-title-distance": `${overflow.distance}px`,
    "--q-sidebar-title-duration": `${overflow.duration}s`,
  } as CSSProperties;

  return (
    <span ref={viewportRef} className="q-sidebar-session-title" data-overflowing={overflow.distance >= 1 || undefined} style={style}>
      <span className="q-sidebar-session-title-clip">
        <span className="q-sidebar-session-title-track">
          <span ref={contentRef} className="q-sidebar-session-title-content" dir="auto">{children}</span>
        </span>
      </span>
    </span>
  );
};
