import { Component, useLayoutEffect } from "react";
import { useThreadViewport } from "@assistant-ui/react";
import { useConversationStore, useConversationStoreApi } from "../../lib/conversation-context";
import { captureViewportAnchor, restoreViewportAnchor, type ThreadViewportAnchor } from "../../lib/thread-scroll-state";
import { loadEarlier } from "../../store/message-pages";
import { useLocale } from "../../localization";

type Props = { messages: readonly { id: string }[]; viewport: HTMLElement | null; more: boolean };

// Measure immediately before React inserts rows, not when the request starts:
// the reader may have moved while IPC or assistant-ui was still catching up.
export class HistoryAnchor extends Component<Props> {
  getSnapshotBeforeUpdate(previous: Props) {
    const { messages, viewport } = this.props;
    const first = previous.messages[0]?.id;
    if (!viewport || previous.viewport !== viewport || !first) return null;
    const prepended = messages[0]?.id !== first && messages.some(message => message.id === first);
    return prepended || previous.more && !this.props.more ? captureViewportAnchor(viewport) ?? null : null;
  }
  componentDidUpdate(_previous: Props, _state: unknown, anchor: ThreadViewportAnchor | null) {
    if (anchor && this.props.viewport) restoreViewportAnchor(this.props.viewport, anchor);
  }
  render() { return null; }
}

export function ThreadHistory({ messages }: Pick<Props, "messages">) {
  const viewport = useThreadViewport(state => state.element.viewport);
  const store = useConversationStoreApi();
  const before = useConversationStore(state => state.historyBefore);
  const loading = useConversationStore(state => !!state.historyRequestId);
  const { t } = useLocale();
  useLayoutEffect(() => {
    if (!viewport || !before) return;
    let previous = viewport.scrollTop;
    const scroll = () => {
      const top = viewport.scrollTop;
      if (top < previous && top < viewport.clientHeight) loadEarlier(store);
      previous = top;
    };
    viewport.addEventListener("scroll", scroll, { passive: true });
    return () => viewport.removeEventListener("scroll", scroll);
  }, [viewport, before, store]);
  return <>
    <HistoryAnchor messages={messages} viewport={viewport} more={!!before} />
    {before && <button type="button" className="mx-auto py-2 text-xs text-muted-foreground hover:text-foreground" disabled={loading}
      onClick={() => loadEarlier(store)}>{t(loading ? "chat.loadingEarlier" : "chat.loadEarlier")}</button>}
  </>;
}
