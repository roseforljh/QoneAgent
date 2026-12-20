import { useConversationStore } from "../../lib/conversation-context";
import { DEFAULT_RUN_PERMISSION_MODE } from "../../lib/run-options";
import { useEffect, useRef, useState, type CSSProperties, type FC, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import { Popover } from "radix-ui";
import { CheckIcon, SnowflakeIcon } from "lucide-react";
import type { RunPermissionMode } from "@qone/protocol";
import { useLocale, type MessageKey } from "../../localization";
import { PermissionGrant, type GrantScope } from "./elements/permission-grant";
import { Dialog, DialogContent } from "../ui/dialog";
import penguinUrl from "../../assets/qone-penguin.png";
import handIcon from "../../assets/codex-icons/hand-light-16.svg";
import shieldCheckIcon from "../../assets/codex-icons/shield-checkmark-light-16.svg";
import shieldIcon from "../../assets/codex-icons/shield-light-16.svg";
import { CodexIcon } from "../ui/CodexIcon";
import "./run-options-popover.css";

const permissionModes = [
  { value: "ask", labelKey: "composer.permissionAsk", descriptionKey: "composer.permissionAskDescription", icon: handIcon },
  { value: "auto", labelKey: "composer.permissionAuto", descriptionKey: "composer.permissionAutoDescription", icon: shieldCheckIcon },
  { value: "full", labelKey: "composer.permissionFull", descriptionKey: "composer.permissionFullDescription", icon: shieldIcon },
] as const;

const SNOWFLAKE_CYCLE_MS = 6400;
const snowflakes = [
  { top: "38%", size: 7 },
  { top: "60%", size: 5 },
  { top: "46%", size: 9 },
  { top: "55%", size: 6 },
  { top: "34%", size: 8 },
  { top: "63%", size: 5 },
  { top: "43%", size: 7 },
  { top: "56%", size: 6 },
] as const;
const TRACK_INSET = 10;
const trackPosition = (position: number) => `calc(${position * 100}% + ${TRACK_INSET - position * TRACK_INSET * 2}px)`;

// Shockwave picker: a capsule track with a filled segment + knob and evenly
// spaced dots that bulge as the knob passes them. Drag or wheel to change.
export const ThinkingWave: FC<{
  options: readonly { value: string; labelKey: MessageKey }[];
  index: number;
  disabled: boolean;
  onSelect: (index: number) => void;
  onPreview: (index: number | undefined) => void;
  showLabel?: boolean;
}> = ({ options, index, disabled, onSelect, onPreview, showLabel = true }) => {
  const { t } = useLocale();
  const trackRef = useRef<HTMLDivElement>(null);
  const [dragging, setDragging] = useState(false);
  const [walkDir, setWalkDir] = useState(1);
  const wheelAcc = useRef(0);
  const indexRef = useRef(index);
  indexRef.current = index;
  const selectRef = useRef(onSelect);
  selectRef.current = onSelect;
  const count = options.length;
  const last = Math.max(1, count - 1);
  const ratio = count ? index / last : 0.5;

  useEffect(() => {
    const track = trackRef.current;
    if (!track || disabled) return undefined;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      wheelAcc.current += event.deltaY + event.deltaX;
      if (Math.abs(wheelAcc.current) < 36) return;
      const step = Math.sign(wheelAcc.current);
      wheelAcc.current = 0;
      const next = Math.min(count - 1, Math.max(0, indexRef.current + step));
      if (next !== indexRef.current) selectRef.current(next);
    };
    track.addEventListener("wheel", onWheel, { passive: false });
    return () => track.removeEventListener("wheel", onWheel);
  }, [disabled, count]);

  if (!count) return null;

  // Preview locally during a drag. Only the final notch writes settings or sends a runtime command.
  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (disabled || dragging || event.button !== 0) return;
    const track = event.currentTarget;
    const { left, width } = track.getBoundingClientRect();
    if (width <= TRACK_INSET * 2) return;
    event.preventDefault();
    track.setPointerCapture(event.pointerId);
    setDragging(true);
    let preview = index;
    const move = (ev: PointerEvent) => {
      if (ev.pointerId !== event.pointerId) return;
      const position = (ev.clientX - left - TRACK_INSET) / (width - TRACK_INSET * 2);
      const next = Math.min(count - 1, Math.max(0, Math.round(position * last)));
      if (next === preview) return;
      setWalkDir(next > preview ? 1 : -1);
      onPreview(preview = next);
    };
    const done = (ev: PointerEvent) => {
      if (ev.pointerId !== event.pointerId) return;
      track.removeEventListener("pointermove", move);
      track.removeEventListener("pointerup", done);
      track.removeEventListener("pointercancel", done);
      track.removeEventListener("lostpointercapture", done);
      setDragging(false);
      onPreview(undefined);
      if (ev.type === "pointerup" && preview !== index) selectRef.current(preview);
    };
    move(event.nativeEvent);
    track.addEventListener("pointermove", move);
    track.addEventListener("pointerup", done);
    track.addEventListener("pointercancel", done);
    track.addEventListener("lostpointercapture", done);
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (disabled) return;
    const step = event.key === "ArrowRight" || event.key === "ArrowUp" ? 1
      : event.key === "ArrowLeft" || event.key === "ArrowDown" ? -1
        : event.key === "Home" ? -count
          : event.key === "End" ? count : 0;
    if (!step) return;
    event.preventDefault();
    const next = Math.min(count - 1, Math.max(0, indexRef.current + step));
    if (next !== indexRef.current) selectRef.current(next);
  };

  return (
    <div className="q-think-wave-row">
      <div
        ref={trackRef}
        role="slider"
        tabIndex={disabled ? -1 : 0}
        aria-label={t("model.thinking")}
        aria-valuemin={0}
        aria-valuemax={count - 1}
        aria-valuenow={index}
        aria-valuetext={t(options[index]?.labelKey ?? "")}
        aria-disabled={disabled || undefined}
        data-dragging={dragging || undefined}
        className="q-think-wave"
        onPointerDown={onPointerDown}
        onKeyDown={onKeyDown}
      >
        <span className="q-think-wave-fill" style={{ width: trackPosition(ratio) }} aria-hidden="true" />
        {/* 雪花按整条轨道宽度流动，clip-path 只负责裁掉填充段以外的部分，
            所以填充伸缩不会改变雪花的速度和位置 */}
        <span
          className="q-think-wave-flakes"
          data-on={ratio > 0 || undefined}
          style={{ clipPath: `inset(0 calc(${(1 - ratio) * 100}% - ${TRACK_INSET - ratio * TRACK_INSET * 2}px) 0 0)`, "--flake-duration": `${SNOWFLAKE_CYCLE_MS}ms` } as CSSProperties}
          aria-hidden="true"
        >
          {snowflakes.map((flake, i) => (
            <span
              key={i}
              className="q-think-wave-flake-lane"
              style={{ top: flake.top, "--flake-delay": `${-i * SNOWFLAKE_CYCLE_MS / snowflakes.length}ms` } as CSSProperties}
            >
              <SnowflakeIcon size={flake.size} className="q-think-wave-flake" />
            </span>
          ))}
        </span>
        {options.map((option, i) => {
          const pos = count > 1 ? i / last : 0.5;
          const wave = Math.max(0, 1 - Math.abs(pos - ratio) * last * 0.85);
          return (
            <i
              key={option.value}
              aria-hidden="true"
              className="q-think-wave-dot"
              data-under-penguin={i === index || undefined}
              style={{ left: trackPosition(pos), transform: `translate(-50%, -50%) scale(${(1 + wave * 1.05).toFixed(3)})` }}
            />
          );
        })}
        <span className="q-think-wave-knob" style={{ left: trackPosition(ratio) }} aria-hidden="true">
          <img
            src={penguinUrl}
            alt=""
            draggable={false}
            className="q-think-wave-penguin"
            data-walking={dragging || undefined}
            style={{ "--dir": walkDir } as CSSProperties}
          />
        </span>
      </div>
      {showLabel && <span className="q-think-wave-label">{t(options[index]?.labelKey ?? "")}</span>}
    </div>
  );
};

export const RunOptionsPopover: FC = () => {
  const { t } = useLocale();
  const [open, setOpen] = useState(false);
  const sessionId = useConversationStore((state) => state.currentSessionId);
  const permissionMode = useConversationStore((state) => (sessionId ? state.runOptionsBySession[sessionId] : state.draftRunOptions)?.permissionMode ?? DEFAULT_RUN_PERMISSION_MODE);
  const setPermission = useConversationStore((state) => state.setRunPermissionMode);
  const setDefaultPermissionMode = useConversationStore((state) => state.setDefaultPermissionMode);
  const [grantScope, setGrantScope] = useState<GrantScope | "pending" | null>(null);
  const [grantDialogOpen, setGrantDialogOpen] = useState(false);
  const [modeBeforeGrant, setModeBeforeGrant] = useState<RunPermissionMode>("ask");
  const modeLabel = t(permissionModes.find((mode) => mode.value === permissionMode)?.labelKey ?? "composer.permissionAsk");
  const modeIcon = permissionModes.find((mode) => mode.value === permissionMode)?.icon ?? handIcon;

  const choosePermissionMode = (mode: RunPermissionMode) => {
    if (mode !== "full") {
      setGrantScope(null);
      setPermission(mode);
      return;
    }
    setModeBeforeGrant(permissionMode);
    setGrantScope("pending");
    setOpen(false);
    setGrantDialogOpen(true);
  };

  const resolvePermissionGrant = (scope: GrantScope) => {
    setGrantScope(null);
    setGrantDialogOpen(false);
    if (scope === "denied") {
      setPermission(modeBeforeGrant);
      return;
    }
    setPermission("full");
    if (scope === "always") setDefaultPermissionMode("full");
  };

  return (
    <>
      <Popover.Root open={open} onOpenChange={setOpen}>
        <span className="q-run-options-trigger-zone inline-flex min-w-0 max-w-full">
          <Popover.Trigger asChild>
            <button type="button" className="q-run-options-trigger" data-state={open ? "open" : "closed"} data-open={open} data-permission-mode={permissionMode} aria-label={`${t("composer.permissions")}：${modeLabel}`} title={`${t("composer.permissions")}：${modeLabel}`} aria-expanded={open}>
              <CodexIcon src={modeIcon} className="size-[15px] shrink-0" />
              <span>{modeLabel}</span>
            </button>
          </Popover.Trigger>
        </span>
        <Popover.Portal>
          <Popover.Content side="top" align="start" sideOffset={10} collisionPadding={12} className="q-run-options-card z-50" aria-label={t("composer.permissions")}
            onOpenAutoFocus={(event) => {
              event.preventDefault();
              (event.currentTarget as HTMLElement).querySelector<HTMLButtonElement>("button[aria-pressed='true']")?.focus();
            }}>
            <section className="q-run-options-section" aria-label={t("composer.permissions")}>
              <div className="q-run-options-modes">
                {permissionModes.map((mode) => {
                  return <button key={mode.value} type="button" data-mode={mode.value} className="q-run-options-mode" aria-pressed={permissionMode === mode.value && grantScope !== "pending"} onClick={() => choosePermissionMode(mode.value as RunPermissionMode)}>
                    <CodexIcon src={mode.icon} className="size-[17px] shrink-0" />
                    <span><strong>{t(mode.labelKey)}</strong><small>{t(mode.descriptionKey)}</small></span>
                    {permissionMode === mode.value && grantScope !== "pending" && <CheckIcon size={16} className="q-run-options-check" aria-hidden="true" />}
                  </button>;
                })}
              </div>
            </section>
          </Popover.Content>
        </Popover.Portal>
      </Popover.Root>
      <Dialog open={grantDialogOpen} onOpenChange={(nextOpen) => {
        setGrantDialogOpen(nextOpen);
        if (!nextOpen) setGrantScope(null);
      }}>
        <DialogContent className="q-permission-dialog" showCloseButton={false}>
          <PermissionGrant
            capability={t("composer.permissionGrantCapability")}
            requester="Qone"
            reach={[
              t("composer.permissionGrantWorkspace"),
              t("composer.permissionGrantTools"),
              t("composer.permissionGrantBoundary"),
            ]}
            scope={grantScope ?? "pending"}
            onGrant={resolvePermissionGrant}
            labels={{
              requestedBy: t("composer.permissionGrantRequestedBy"),
              thisGrants: t("composer.permissionGrantThisGrants"),
              deny: t("composer.permissionGrantDeny"),
              session: t("composer.permissionGrantSession"),
              always: t("composer.permissionGrantAlways"),
              pending: t("composer.permissionGrantPending"),
              denied: t("composer.permissionGrantDenied"),
              granted: t("composer.permissionGrantGranted"),
            }}
            className="q-permission-grant-dialog-card"
          />
        </DialogContent>
      </Dialog>
    </>
  );
};
