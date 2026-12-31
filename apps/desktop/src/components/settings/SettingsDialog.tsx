import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import {
  Bot,
  BotMessageSquare,
  BrainCircuit,
  ChartNoAxesColumn,
  CircleUserRound,
  Command,
  HardDrive,
  MonitorCog,
  Settings2,
  SlidersHorizontal,
  X,
} from "lucide-react";
import backIcon from "../../assets/codex-icons/arrow-left-lg-light-16.svg";
import brainIcon from "../../assets/codex-icons/brain-light-16.svg";
import desktopIcon from "../../assets/codex-icons/desktop-light-16.svg";
import microphoneIcon from "../../assets/codex-icons/microphone-light-16.svg";
import searchIcon from "../../assets/codex-icons/magnifying-glass-lg-light-16.svg";
import chatsIcon from "../../assets/codex-icons/chat-bubbles-on-bubble-light-16.svg";
import { getConfirmationRequest } from "../../lib/confirm-action";
import { cn } from "../../lib/utils";
import { useLocale, type MessageKey } from "../../localization";
import { CodexIcon } from "../ui/CodexIcon";
import { CompactionSection } from "./compaction-section";
import { ConfigurationSection } from "./configuration-section";
import { ExecutionSection } from "./execution/execution-section";
import { GeneralSection } from "./general-section";
import { McpSection } from "./mcp-section";
import { MemorySection } from "./memory/memory-section";
import { ModelsSection } from "./models-section";
import { PersonalizationSection } from "./personalization-section";
import { ServersSection } from "./servers/servers-section";
import { SessionsSection } from "./sessions-section";
import { SkillsSection } from "./SkillsSection";
import { StorageSection } from "./storage-section";
import { SubagentsSection } from "./subagents-section";
import { VoiceSection } from "./voice-section";
import "./model-layout.css";
import "./settings-fullscreen.css";

export type SettingsSectionId =
  | "general"
  | "personalization"
  | "sessions"
  | "memory"
  | "execution"
  | "storage"
  | "servers"
  | "configuration"
  | "models"
  | "mcp"
  | "skills"
  | "subagents"
  | "voice"
  | "compaction";

type SettingsGroupKey = "primary" | "data" | "integrations" | "models";

type SettingsSection = {
  id: SettingsSectionId;
  group: SettingsGroupKey;
  labelKey: `nav.${SettingsSectionId}`;
  keywords: string;
  icon: (props: { size?: number }) => ReactNode;
};

const MemoryIcon = ({ size }: { size?: number }) => <CodexIcon src={brainIcon} style={{ width: size, height: size }} />;
const SessionsIcon = ({ size }: { size?: number }) => <CodexIcon src={chatsIcon} style={{ width: size, height: size }} />;
const StorageIcon = ({ size }: { size?: number }) => <HardDrive size={size ?? 16} />;
const ChartIcon = ({ size }: { size?: number }) => <ChartNoAxesColumn size={size ?? 16} />;
const ServersIcon = ({ size }: { size?: number }) => <CodexIcon src={desktopIcon} style={{ width: size, height: size }} />;
const VoiceIcon = ({ size }: { size?: number }) => <CodexIcon src={microphoneIcon} style={{ width: size, height: size }} />;

const ORDER_STORAGE_KEY = "qone-settings-section-order";
const LONG_PRESS_MS = 280;
const WIDE_SECTIONS = new Set<SettingsSectionId>([
  "memory",
  "execution",
  "servers",
  "mcp",
  "skills",
  "configuration",
  "models",
  "voice",
  "subagents",
]);
const SUBDIALOG_SELECTOR =
  '.settings-subdialog-layer, .nested-dialog, .skill-cloud-overlay, .skill-create-overlay, .settings-skill-package-dialog, [role="alertdialog"]';

const SETTINGS_GROUPS: readonly { key: SettingsGroupKey; titleKey?: MessageKey }[] = [
  { key: "primary" },
  { key: "data", titleKey: "settings.group.data" },
  { key: "integrations", titleKey: "settings.group.integrations" },
  { key: "models", titleKey: "settings.group.models" },
];

const SETTINGS_SECTIONS: SettingsSection[] = [
  { id: "general", group: "primary", labelKey: "nav.general", keywords: "theme appearance language contrast accent update 主题 外观 语言 对比度 强调色 更新 常规 通用 管理员", icon: Settings2 },
  { id: "personalization", group: "primary", labelKey: "nav.personalization", keywords: "prompt profile avatar global system 提示词 全局 个人资料 头像 偏好", icon: CircleUserRound },
  { id: "sessions", group: "data", labelKey: "nav.sessions", keywords: "chat session history delete manage clean 会话 聊天 历史 删除 管理 清理", icon: SessionsIcon },
  { id: "memory", group: "data", labelKey: "nav.memory", keywords: "memory notes recall experience 记忆 笔记 回忆 经验 反思", icon: MemoryIcon },
  { id: "execution", group: "data", labelKey: "nav.execution", keywords: "stats usage token cost analytics 执行 统计 用量 费用", icon: ChartIcon },
  { id: "compaction", group: "data", labelKey: "nav.compaction", keywords: "context compact threshold auto 上下文 压缩 阈值 自动压缩", icon: SlidersHorizontal },
  { id: "storage", group: "data", labelKey: "nav.storage", keywords: "storage disk space cache clean backup 存储 空间 磁盘 缓存 清理 备份", icon: StorageIcon },
  { id: "servers", group: "integrations", labelKey: "nav.servers", keywords: "ssh remote host terminal linux 服务器 远程 主机 终端 密钥", icon: ServersIcon },
  { id: "mcp", group: "integrations", labelKey: "nav.mcp", keywords: "mcp server oauth tool google github 插件 集成 工具", icon: Command },
  { id: "skills", group: "integrations", labelKey: "nav.skills", keywords: "skill workflow claude 技能 工作流 扩展", icon: BrainCircuit },
  { id: "configuration", group: "models", labelKey: "nav.configuration", keywords: "provider api key endpoint antigravity vertex openai gemini claude 供应商 接口 密钥 商家", icon: MonitorCog },
  { id: "models", group: "models", labelKey: "nav.models", keywords: "model thinking reasoning image video audio 模型 思考 推理 多模态", icon: Bot },
  { id: "voice", group: "models", labelKey: "nav.voice", keywords: "voice speech stt whisper dictation microphone audio transcribe 语音 听写 麦克风 识别 转写 本地 模型", icon: VoiceIcon },
  { id: "subagents", group: "models", labelKey: "nav.subagents", keywords: "subagent agent delegate team 子代理 代理 分派", icon: BotMessageSquare },
];

const SECTION_MAP = new Map(SETTINGS_SECTIONS.map((section) => [section.id, section]));
const DEFAULT_ORDER = SETTINGS_SECTIONS.map((section) => section.id);

export function isSettingsSectionId(value: unknown): value is SettingsSectionId {
  return typeof value === "string" && SECTION_MAP.has(value as SettingsSectionId);
}

function loadSectionOrder(): SettingsSectionId[] {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(ORDER_STORAGE_KEY) ?? "[]") as unknown;
    if (!Array.isArray(parsed)) return DEFAULT_ORDER;
    const validOrder = parsed.filter((id): id is SettingsSectionId => isSettingsSectionId(id));
    const order = [...new Set(validOrder)];
    if (!order.length) return DEFAULT_ORDER;
    // 新增设置项按默认位置插入，避免已有顺序丢项。
    for (const id of DEFAULT_ORDER) {
      if (order.includes(id)) continue;
      const previous = DEFAULT_ORDER.slice(0, DEFAULT_ORDER.indexOf(id)).reverse().find((candidate) => order.includes(candidate));
      order.splice(previous ? order.indexOf(previous) + 1 : 0, 0, id);
    }
    return order;
  } catch {
    return DEFAULT_ORDER;
  }
}

function SectionContent({ activeSection, onClose, onOpenSection }: { activeSection: SettingsSectionId; onClose: () => void; onOpenSection: (id: SettingsSectionId) => void }) {
  switch (activeSection) {
    case "general": return <GeneralSection />;
    case "personalization": return <PersonalizationSection />;
    case "memory": return <MemorySection onOpenExecution={() => onOpenSection("execution")} onResumed={onClose} />;
    case "sessions": return <SessionsSection onClose={onClose} />;
    case "storage": return <StorageSection onOpenSection={onOpenSection} />;
    case "execution": return <ExecutionSection />;
    case "servers": return <ServersSection onClose={onClose} />;
    case "configuration": return <ConfigurationSection />;
    case "models": return <ModelsSection />;
    case "mcp": return <McpSection />;
    case "skills": return <SkillsSection onClose={onClose} />;
    case "subagents": return <SubagentsSection />;
    case "voice": return <VoiceSection />;
    case "compaction": return <CompactionSection />;
  }
}

export function SettingsDialog({ open, onClose, initialSection }: { open: boolean; onClose: () => void; initialSection?: SettingsSectionId }) {
  const { t } = useLocale();
  const reduceMotion = useReducedMotion();
  const [activeSection, setActiveSection] = useState<SettingsSectionId>(initialSection ?? "general");
  const [sectionOrder, setSectionOrder] = useState<SettingsSectionId[]>(loadSectionOrder);
  const [searchQuery, setSearchQuery] = useState("");
  const [draggingId, setDraggingId] = useState<SettingsSectionId | null>(null);
  const [dragPoint, setDragPoint] = useState({ x: 0, y: 0 });
  const backButtonRef = useRef<HTMLButtonElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const contentRef = useRef<HTMLElement>(null);
  const longPressTimerRef = useRef<number | null>(null);
  const dragIdRef = useRef<SettingsSectionId | null>(null);
  const dragPointerIdRef = useRef<number | null>(null);
  const pointerDownRef = useRef(false);
  const pointerStartRef = useRef({ x: 0, y: 0 });
  const dragPointRef = useRef({ x: 0, y: 0 });
  const dragOriginOrderRef = useRef<SettingsSectionId[] | null>(null);
  const suppressClickRef = useRef(false);

  useEffect(() => {
    try {
      window.localStorage.setItem(ORDER_STORAGE_KEY, JSON.stringify(sectionOrder));
    } catch {
      // 无持久化存储环境（如受限单测）直接跳过。
    }
  }, [sectionOrder]);

  useEffect(() => {
    if (!open) return;
    if (initialSection) setActiveSection(initialSection);
    setSearchQuery("");
  }, [open, initialSection]);

  useEffect(() => {
    if (!open) return;
    if (contentRef.current) contentRef.current.scrollTop = 0;
  }, [activeSection, open]);

  useEffect(() => {
    if (!open) return;
    const previouslyFocused = document.activeElement as HTMLElement | null;
    const focusTimer = window.setTimeout(() => {
      // A menu opened in a body portal may already have taken focus. Don't dismiss it.
      if (document.activeElement === previouslyFocused || document.activeElement === document.body) {
        backButtonRef.current?.focus();
      }
    }, 0);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (getConfirmationRequest() || document.querySelector(SUBDIALOG_SELECTOR)) return;
      if (searchInputRef.current?.value) {
        event.preventDefault();
        setSearchQuery("");
        return;
      }
      event.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.clearTimeout(focusTimer);
      window.removeEventListener("keydown", onKeyDown);
      previouslyFocused?.focus();
    };
  }, [open, onClose]);

  const clearLongPress = () => {
    if (longPressTimerRef.current !== null) window.clearTimeout(longPressTimerRef.current);
    longPressTimerRef.current = null;
  };

  const clearInteraction = () => {
    clearLongPress();
    pointerDownRef.current = false;
    const wasDragging = Boolean(dragIdRef.current);
    if (wasDragging) {
      suppressClickRef.current = true;
      window.setTimeout(() => { suppressClickRef.current = false; }, 0);
    }
    dragIdRef.current = null;
    dragPointerIdRef.current = null;
    dragOriginOrderRef.current = null;
    setDraggingId(null);
  };

  const cancelDrag = () => {
    if (dragIdRef.current && dragOriginOrderRef.current) setSectionOrder(dragOriginOrderRef.current);
    clearInteraction();
  };

  const activateDrag = (id: SettingsSectionId, point = pointerStartRef.current) => {
    clearLongPress();
    dragIdRef.current = id;
    dragOriginOrderRef.current = [...sectionOrder];
    dragPointRef.current = point;
    setDragPoint(point);
    setDraggingId(id);
    navigator.vibrate?.(20);
  };

  const beginLongPress = (id: SettingsSectionId, event: ReactPointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0 || searchQuery.trim()) return;
    clearLongPress();
    pointerDownRef.current = true;
    pointerStartRef.current = { x: event.clientX, y: event.clientY };
    dragPointerIdRef.current = event.pointerId;
    longPressTimerRef.current = window.setTimeout(() => {
      activateDrag(id, pointerStartRef.current);
    }, LONG_PRESS_MS);
  };

  const getPreviewOrder = (order: SettingsSectionId[], dragging: SettingsSectionId, dropY: number) => {
    const remaining = order.filter((id) => id !== dragging);
    const insertIndex = remaining.findIndex((id) => {
      const element = document.querySelector<HTMLElement>(`[data-settings-nav-id="${id}"]`);
      if (!element) return false;
      const rect = element.getBoundingClientRect();
      return dropY < rect.top + rect.height / 2;
    });
    const nextOrder = [...remaining];
    nextOrder.splice(insertIndex < 0 ? remaining.length : insertIndex, 0, dragging);
    return nextOrder;
  };

  const commitDrop = (dropY: number, pointerId?: number) => {
    if (pointerId !== undefined && dragPointerIdRef.current !== null && pointerId !== dragPointerIdRef.current) return;
    const dragging = dragIdRef.current;
    if (!dragging) {
      clearInteraction();
      return;
    }
    setSectionOrder((currentOrder) => getPreviewOrder(currentOrder, dragging, dropY));
    clearInteraction();
  };

  const handleButtonPointerUp = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (dragIdRef.current) commitDrop(event.clientY, event.pointerId);
    else clearInteraction();
  };

  useEffect(() => {
    const cancelPendingPointer = () => {
      if (dragIdRef.current) return;
      clearInteraction();
    };
    window.addEventListener("pointerup", cancelPendingPointer);
    window.addEventListener("pointercancel", cancelPendingPointer);
    return () => {
      window.removeEventListener("pointerup", cancelPendingPointer);
      window.removeEventListener("pointercancel", cancelPendingPointer);
    };
  }, []);

  useEffect(() => {
    if (!draggingId) return;
    const handleWindowPointerMove = (event: PointerEvent) => {
      if (dragPointerIdRef.current !== null && event.pointerId !== dragPointerIdRef.current) return;
      event.preventDefault();
      const point = { x: event.clientX, y: event.clientY };
      dragPointRef.current = point;
      setDragPoint(point);
      const dragging = dragIdRef.current;
      if (dragging) setSectionOrder((currentOrder) => getPreviewOrder(currentOrder, dragging, event.clientY));
    };
    const handleWindowPointerUp = (event: PointerEvent) => commitDrop(event.clientY, event.pointerId);
    window.addEventListener("pointermove", handleWindowPointerMove, { passive: false });
    window.addEventListener("pointerup", handleWindowPointerUp);
    window.addEventListener("pointercancel", cancelDrag);
    return () => {
      window.removeEventListener("pointermove", handleWindowPointerMove);
      window.removeEventListener("pointerup", handleWindowPointerUp);
      window.removeEventListener("pointercancel", cancelDrag);
    };
  }, [draggingId]);

  const handlePointerMoveBeforeDrag = (id: SettingsSectionId, event: ReactPointerEvent<HTMLButtonElement>) => {
    if (searchQuery.trim()) return;
    const distance = Math.hypot(event.clientX - pointerStartRef.current.x, event.clientY - pointerStartRef.current.y);
    if (pointerDownRef.current && !dragIdRef.current && distance > 7) {
      event.preventDefault();
      activateDrag(id, { x: event.clientX, y: event.clientY });
    }
  };

  const moveSectionByKeyboard = (id: SettingsSectionId, direction: -1 | 1) => {
    setSectionOrder((currentOrder) => {
      const currentIndex = currentOrder.indexOf(id);
      const nextIndex = currentIndex + direction;
      if (nextIndex < 0 || nextIndex >= currentOrder.length) return currentOrder;
      const nextOrder = [...currentOrder];
      [nextOrder[currentIndex], nextOrder[nextIndex]] = [nextOrder[nextIndex], nextOrder[currentIndex]];
      return nextOrder;
    });
  };

  const normalizedQuery = searchQuery.trim().toLowerCase();
  const orderedSections = useMemo(
    () => sectionOrder.map((id) => SECTION_MAP.get(id)!).filter(Boolean),
    [sectionOrder],
  );
  const filteredSections = useMemo(() => {
    if (!normalizedQuery) return orderedSections;
    return orderedSections.filter((section) => {
      const groupTitle = SETTINGS_GROUPS.find((group) => group.key === section.group)?.titleKey;
      const searchable = `${t(section.labelKey)} ${groupTitle ? t(groupTitle) : ""} ${section.keywords}`.toLowerCase();
      return searchable.includes(normalizedQuery);
    });
  }, [orderedSections, normalizedQuery, t]);

  const groupedSections = useMemo(() => {
    if (normalizedQuery) return [{ key: "search" as const, titleKey: undefined, sections: filteredSections }];
    return SETTINGS_GROUPS
      .map((group) => ({
        ...group,
        sections: orderedSections.filter((section) => section.group === group.key),
      }))
      .filter((group) => group.sections.length > 0);
  }, [normalizedQuery, filteredSections, orderedSections]);

  const handleNavKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.altKey || (event.key !== "ArrowDown" && event.key !== "ArrowUp")) return;
    const current = event.target instanceof Element ? event.target.closest<HTMLButtonElement>("[data-settings-nav-id]") : null;
    if (!current) return;
    const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("[data-settings-nav-id]")];
    const next = buttons[buttons.indexOf(current) + (event.key === "ArrowDown" ? 1 : -1)];
    if (!next) return;
    event.preventDefault();
    next.focus();
    const nextId = next.getAttribute("data-settings-nav-id");
    if (isSettingsSectionId(nextId)) setActiveSection(nextId);
  };

  const portalTarget = typeof document !== "undefined" ? (document.querySelector(".q-app-content") ?? document.body) : null;
  if (!portalTarget) return null;

  return createPortal(
    <AnimatePresence>
      {open && (
        <motion.div
          className="settings-dialog-layer settings-fullscreen-layer"
          data-settings-fullscreen
          initial={reduceMotion ? false : { opacity: 0, scale: 0.992 }}
          animate={{ opacity: 1, scale: 1 }}
          exit={reduceMotion ? { opacity: 0 } : { opacity: 0, scale: 0.992 }}
          transition={reduceMotion ? { duration: 0 } : { duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
        >
          <div
            className={cn(
              "settings-dialog settings-fullscreen-shell",
              (activeSection === "models" || activeSection === "configuration") && "is-model-page",
              WIDE_SECTIONS.has(activeSection) && "is-wide-page",
              draggingId && "is-dragging",
            )}
            role="dialog"
            aria-modal="true"
            aria-label={t("common.settings")}
          >
            <aside className="settings-dialog-sidebar">
              <button
                ref={backButtonRef}
                className="settings-back-button"
                type="button"
                onClick={onClose}
                aria-label={t("common.closeSettings")}
              >
                <CodexIcon src={backIcon} className="size-4 shrink-0" />
                <span>{t("settings.backToApp")}</span>
              </button>

              <label className="settings-sidebar-search">
                <CodexIcon src={searchIcon} className="size-4 shrink-0" />
                <input
                  ref={searchInputRef}
                  type="search"
                  value={searchQuery}
                  onChange={(event) => setSearchQuery(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && filteredSections[0]) {
                      event.preventDefault();
                      setActiveSection(filteredSections[0].id);
                    }
                  }}
                  placeholder={t("common.search")}
                  aria-label={t("common.search")}
                  autoComplete="off"
                />
                {searchQuery && (
                  <button
                    type="button"
                    className="settings-sidebar-search-clear"
                    onClick={() => {
                      setSearchQuery("");
                      searchInputRef.current?.focus();
                    }}
                    aria-label={t("settings.clearSearch")}
                  >
                    <X size={13} />
                  </button>
                )}
              </label>

              <nav
                className={cn("settings-dialog-nav", draggingId && "is-dragging-nav")}
                aria-label={t("accessibility.settings")}
                onKeyDown={handleNavKeyDown}
              >
                {filteredSections.length > 0 ? (
                  groupedSections.map((group) => (
                    <section key={group.key} className="settings-nav-group">
                      {group.titleKey && <h2 className="settings-nav-group-title">{t(group.titleKey)}</h2>}
                      <div className="settings-nav-group-items">
                        {group.sections.map((section) => {
                          const Icon = section.icon;
                          const id = section.id;
                          return (
                            <motion.div key={id} layout={!normalizedQuery} transition={{ type: "spring", stiffness: 520, damping: 38 }}>
                              <button
                                type="button"
                                data-settings-nav-id={id}
                                className={cn("settings-dialog-nav-item", activeSection === id && "is-active", draggingId === id && "is-dragging")}
                                aria-current={activeSection === id ? "page" : undefined}
                                aria-label={`${t(section.labelKey)}. ${t("nav.dragHint")}`}
                                onClick={() => {
                                  if (!suppressClickRef.current) setActiveSection(id);
                                }}
                                onPointerDown={(event) => beginLongPress(id, event)}
                                onPointerMove={(event) => handlePointerMoveBeforeDrag(id, event)}
                                onPointerUp={handleButtonPointerUp}
                                onPointerCancel={cancelDrag}
                                onKeyDown={(event) => {
                                  if (!event.altKey || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
                                  event.preventDefault();
                                  moveSectionByKeyboard(id, event.key === "ArrowUp" ? -1 : 1);
                                }}
                              >
                                <Icon size={16} />
                                <span><strong>{t(section.labelKey)}</strong></span>
                              </button>
                            </motion.div>
                          );
                        })}
                      </div>
                    </section>
                  ))
                ) : (
                  <p className="settings-nav-empty">{t("settings.searchEmpty")}</p>
                )}
              </nav>
            </aside>

            <main ref={contentRef} className="settings-dialog-content" aria-live="polite">
              <AnimatePresence mode="wait" initial={false}>
                <motion.div
                  key={activeSection}
                  className="settings-dialog-section"
                  initial={reduceMotion ? false : { opacity: 0, y: 6 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={reduceMotion ? { opacity: 0 } : { opacity: 0, y: -4 }}
                  transition={reduceMotion ? { duration: 0 } : { duration: 0.14, ease: [0.22, 1, 0.36, 1] }}
                >
                  <SectionContent activeSection={activeSection} onClose={onClose} onOpenSection={setActiveSection} />
                </motion.div>
              </AnimatePresence>
            </main>
          </div>
          {draggingId && (() => {
            const section = SECTION_MAP.get(draggingId)!;
            const Icon = section.icon;
            return (
              <div className="settings-drag-preview" style={{ top: dragPoint.y, left: Math.max(12, dragPoint.x - 104) }}>
                <Icon size={16} />
                <strong>{t(section.labelKey)}</strong>
              </div>
            );
          })()}
        </motion.div>
      )}
    </AnimatePresence>,
    portalTarget,
  );
}
