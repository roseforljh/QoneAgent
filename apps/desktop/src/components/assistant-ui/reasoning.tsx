import { memo, useId, useMemo, useRef, useState } from "react";
import { motion, useReducedMotion } from "motion/react";
import { useAuiState, type ReasoningMessagePartComponent } from "@assistant-ui/react";
import ReactMarkdown from "react-markdown";
import { splitMarkdownBlocks, type MarkdownBlockState } from "../../lib/markdown-blocks";
import { Collapsible, CollapsibleTrigger } from "../ui/collapsible";
import { CodexChevronRightIcon } from "./execution-icons";
import { MeasuredCollapse } from "./elements/measured-collapse";
import { FadeScroll, ShimmerLabel } from "./elements/surfaces";
import { hasExpandableReasoning, useReasoningPreview } from "./reasoning-preview";
import { ReasoningPreviewLabel } from "./reasoning-preview-label";
import { useLocale } from "../../localization";
import "./reasoning.css";

// Disclosure and fade state changes must not reparse the entire reasoning text,
// and streaming re-parses only the block still growing.
const ReasoningBlock = memo(function ReasoningBlock({ text }: { text: string }) {
  return <ReactMarkdown allowedElements={["p", "br"]} unwrapDisallowed skipHtml>{text}</ReactMarkdown>;
});
const ReasoningText = memo(function ReasoningText({ text }: { text: string }) {
  const splitState = useRef<MarkdownBlockState | undefined>(undefined);
  const blocks = useMemo(() => {
    const result = splitMarkdownBlocks(text, splitState.current);
    splitState.current = result.state;
    return result.blocks;
  }, [text]);
  return <>{blocks.map((block, index) => <ReasoningBlock key={index} text={block} />)}</>;
});

export const Reasoning: ReasoningMessagePartComponent = () => {
  const { t } = useLocale();
  const reduceMotion = useReducedMotion();
  const part = useAuiState((s) => s.part.type === "reasoning" ? s.part : null);
  const messageRunning = useAuiState((s) => s.message.status?.type === "running");
  const hasText = Boolean(part?.text.trim());
  const running = hasText && messageRunning && part?.status.type === "running";
  const [open, setOpen] = useState(false);
  const [overflow, setOverflow] = useState(false);
  const panelId = useId();
  const preview = useReasoningPreview(part?.text ?? "", running);

  if (!part || !hasText) return null;
  const label = preview.text || t("chat.reasoningActive");
  const canExpand = running || overflow || hasExpandableReasoning(part.text, preview.text);

  if (!canExpand) {
    return <div className="q-reasoning" data-slot="reasoning" data-running={false} data-expandable="false">
      <div title={label} className="q-reasoning-static">
        {preview.text ? <ReasoningPreviewLabel preview={preview} running={false} onOverflowChange={setOverflow} /> : label}
      </div>
    </div>;
  }

  return <Collapsible open={open} onOpenChange={setOpen} className="q-reasoning" data-slot="reasoning" data-running={running} data-expandable="true">
    <div className="q-disclosure-sticky"><CollapsibleTrigger title={label} aria-label={label} aria-controls={panelId} className="q-reasoning-trigger group/reasoning">
      {preview.text ? <ReasoningPreviewLabel preview={preview} running={running} onOverflowChange={setOverflow} /> : <ShimmerLabel active={running}>{label}</ShimmerLabel>}
      <CodexChevronRightIcon className="q-reasoning-chevron size-3.5 shrink-0" />
    </CollapsibleTrigger></div>
    <MeasuredCollapse id={panelId} open={open}>
      <motion.div
        initial={false}
        animate={{ y: open || reduceMotion ? 0 : -4 }}
        transition={{ duration: reduceMotion ? 0 : 0.24, ease: [0.32, 0.72, 0, 1] }}
      >
        <FadeScroll
          className="q-reasoning-content"
          role="region"
          aria-label={t("chat.reasoning")}
          tabIndex={0}
          autoScrollToBottom={running}
        >
          <ReasoningText text={part.text} />
        </FadeScroll>
      </motion.div>
    </MeasuredCollapse>
  </Collapsible>;
};
