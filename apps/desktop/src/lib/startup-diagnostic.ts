import { invoke, isDesktop } from "./desktop-bridge";

export function reportStartup(message: string) {
  if (import.meta.env.DEV && isDesktop()) {
    void invoke("frontend_diagnostic", { message }).catch(console.error);
  }
}

/** 把渲染错误写进 ~/.qone/logs/ui-crash.log，正式版同样生效。 */
export function reportCrash(error: unknown, componentStack?: string | null) {
  console.error(error, componentStack);
  if (!isDesktop()) return;
  const detail = error instanceof Error ? error.stack || error.message : String(error);
  void invoke("frontend_diagnostic", { crash: true, message: `${detail}\nComponents:${componentStack ?? ""}` }).catch(console.error);
}
