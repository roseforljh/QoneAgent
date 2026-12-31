import { create } from "zustand";
import { listen } from "./desktop-bridge";

/** Mirrors BrowserPageState in electron/browser-page.ts. */
export interface BrowserPageInfo {
  title: string;
  favicon?: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  error?: string;
  failedUrl?: string;
  find?: { active: number; total: number };
}

/** Live page state by browser id, for as long as the native page exists: hidden AI pages and tab labels need it too. */
export const useBrowserPages = create<Record<string, BrowserPageInfo | undefined>>(() => ({}));

void listen<(BrowserPageInfo & { browserId: string; closed?: undefined }) | { browserId: string; closed: true }>("browser:state", ({ payload }) => {
  const { browserId, closed, ...page } = payload;
  if (closed) useBrowserPages.setState(({ [browserId]: _closed, ...pages }) => pages, true);
  else useBrowserPages.setState({ [browserId]: page as BrowserPageInfo });
});
