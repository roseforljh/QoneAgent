import { useSyncExternalStore } from "react";
import { invoke } from "./lib/desktop-bridge";
import { en } from "./i18n/en";
import { zh, type MessageKey } from "./i18n/zh-CN";
import { GENERAL_SETTINGS_KEY, normalizeLanguageSetting, resolveLocale, type LanguageSetting, type Locale } from "./locale-core";

export type { MessageKey } from "./i18n/zh-CN";
export { GENERAL_SETTINGS_KEY, resolveLocale } from "./locale-core";
export type { LanguageSetting, Locale } from "./locale-core";
export type LocalizedMessage = { key: MessageKey; values?: Record<string, string | number> };

const LANGUAGE_EVENT = "qone-language-change";
// A denied storage write must not prevent language switching in this window.
const unsavedLanguages = new WeakMap<Window, LanguageSetting>();
// Only cache while the window's change listeners can refresh the setting.
const activeLanguages = new WeakMap<Window, { setting: LanguageSetting; listeners: Set<() => void>; stop: () => void }>();

export function readGeneralSettings(): Record<string, unknown> {
  try {
    const saved: unknown = JSON.parse(window.localStorage.getItem(GENERAL_SETTINGS_KEY) ?? "{}");
    return saved && typeof saved === "object" && !Array.isArray(saved) ? saved as Record<string, unknown> : {};
  } catch { return {}; }
}

export function getLanguageSetting(): LanguageSetting {
  if (typeof window === "undefined") return "auto";
  return activeLanguages.get(window)?.setting ?? readLanguageSetting();
}

function readLanguageSetting(): LanguageSetting {
  const unsaved = unsavedLanguages.get(window);
  if (unsaved) return unsaved;
  const { language } = readGeneralSettings();
  return normalizeLanguageSetting(language);
}

export function applyLocale() {
  document.documentElement.lang = resolveLocale(getLanguageSetting());
  if ((window as Window & { electronBridge?: unknown }).electronBridge) {
    const keys = ["show", "quit", "completed", "undo", "redo", "cut", "copy", "paste", "selectAll", "copyLink", "copyImage", "saveImage", "permissionMedia", "permissionLocation", "permissionScreen", "permissionAllow", "permissionBlock"] as const;
    void invoke("set_native_copy", { copy: Object.fromEntries(keys.map((key) => [key, translateCurrent(`native.${key}`)])) }).catch((error) => console.warn("Failed to synchronize native language", error));
  }
}

function watchLanguage(owner: Window) {
  const active = { setting: readLanguageSetting(), listeners: new Set<() => void>(), stop };
  function refresh() {
    active.setting = readLanguageSetting();
    for (const listener of active.listeners) listener();
  }
  function onStorage(event: StorageEvent) {
    if (event.key !== GENERAL_SETTINGS_KEY && event.key !== null) return;
    unsavedLanguages.delete(owner);
    refresh();
  }
  function stop() {
    owner.removeEventListener(LANGUAGE_EVENT, refresh);
    owner.removeEventListener("languagechange", refresh);
    owner.removeEventListener("storage", onStorage);
    activeLanguages.delete(owner);
  }
  owner.addEventListener(LANGUAGE_EVENT, refresh);
  owner.addEventListener("languagechange", refresh);
  owner.addEventListener("storage", onStorage);
  activeLanguages.set(owner, active);
  return active;
}

export function subscribeLanguage(onChange: () => void) {
  const active = activeLanguages.get(window) ?? watchLanguage(window);
  active.listeners.add(onChange);
  return () => {
    if (active.listeners.delete(onChange) && !active.listeners.size) active.stop();
  };
}

// Run before rendering so restored language applies even when Settings is closed.
export function initLocale() {
  const dispose = subscribeLanguage(applyLocale);
  applyLocale();
  return dispose;
}

export function saveLanguageSetting(language: LanguageSetting) {
  try {
    window.localStorage.setItem(GENERAL_SETTINGS_KEY, JSON.stringify({ ...readGeneralSettings(), language }));
    unsavedLanguages.delete(window);
  } catch {
    unsavedLanguages.set(window, language);
  }
  window.dispatchEvent(new Event(LANGUAGE_EVENT));
  if (!activeLanguages.get(window)?.listeners.has(applyLocale)) applyLocale();
}

export function translate(locale: Locale, key: MessageKey, values?: Record<string, string | number>): string {
  const message = (locale === "en" ? en : zh)[key];
  return message.replace(/\{(\w+)\}/g, (placeholder, name: string) => String(values?.[name] ?? placeholder));
}

/** Resolve at call time so adapters and store actions follow the current setting. */
export function translateCurrent(key: MessageKey, values?: Record<string, string | number>): string {
  return translate(resolveLocale(getLanguageSetting()), key, values);
}

const translators = {
  en: (key: MessageKey, values?: Record<string, string | number>) => translate("en", key, values),
  "zh-CN": (key: MessageKey, values?: Record<string, string | number>) => translate("zh-CN", key, values),
};

function getSnapshot() {
  const setting = getLanguageSetting();
  return `${setting}:${resolveLocale(setting)}` as const;
}

export function useLocale() {
  const snapshot = useSyncExternalStore(subscribeLanguage, getSnapshot, getSnapshot);
  const [languageSetting, locale] = snapshot.split(":") as [LanguageSetting, Locale];
  return { locale, languageSetting, t: translators[locale] };
}
