import { memo } from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { ShimmerLabel } from "./elements/surfaces";
import { OverflowFade } from "./elements/overflow-fade";
import type { ReasoningPreview } from "./reasoning-preview";

export const ReasoningPreviewLabel = memo(function ReasoningPreviewLabel({ preview, running, onOverflowChange }: {
  preview: ReasoningPreview;
  running: boolean;
  onOverflowChange?: (overflow: boolean) => void;
}) {
  const reduceMotion = useReducedMotion();
  return <span className="q-reasoning-preview relative block min-w-0 overflow-hidden" aria-hidden="true">
    {running && !reduceMotion ? <AnimatePresence initial={false} mode="popLayout">
      {/* `transform` 与 opacity 同在合成线程运行；用 `y` 时位移走主线程，流式渲染卡顿时透明度已完成而位移滞后，下一行会从底部露出。 */}
      <motion.span key={preview.start} className="block"
        initial={{ transform: "translateY(100%)", opacity: 0 }}
        animate={{ transform: "translateY(0%)", opacity: 1 }}
        exit={{ transform: "translateY(-100%)", opacity: 0 }}
        transition={{ duration: 0.18, ease: "easeOut" }}>
        <OverflowFade onOverflowChange={onOverflowChange}><ShimmerLabel>{preview.text}</ShimmerLabel></OverflowFade>
      </motion.span>
    </AnimatePresence> : <OverflowFade onOverflowChange={onOverflowChange}>{preview.text}</OverflowFade>}
  </span>;
});
