import { useEffect, useState } from "react";
import type { ErrorComponentProps } from "@tanstack/react-router";
import { useLocale } from "../localization";

/** 恢复后这段时间内再次出错，说明重试无效，停下来显示报错。 */
const RETRY_WINDOW_MS = 10_000;
let lastRecoveryAt = -Infinity;

/** 会话数据在 store 和运行时进程里，重新挂载界面即可从偶发的渲染错误中恢复。 */
export function CrashRecovery({ error, reset }: Pick<ErrorComponentProps, "error" | "reset">) {
  const { t } = useLocale();
  const [recovering, setRecovering] = useState(() => Date.now() - lastRecoveryAt > RETRY_WINDOW_MS);
  useEffect(() => {
    if (!recovering) return;
    lastRecoveryAt = Date.now();
    // 重试时立刻再次出错会沿用本组件实例，因此先退出恢复态。
    setRecovering(false);
    reset();
  }, []);
  if (recovering) return null;
  return (
    <main role="alert" className="flex h-full flex-col items-start gap-3 overflow-auto bg-background p-8 text-foreground">
      <h1 className="text-lg font-medium">{t("crash.title")}</h1>
      <p className="text-sm text-muted-foreground">{t("crash.description")}</p>
      <button type="button" onClick={() => window.location.reload()} className="rounded-md bg-foreground px-3 py-1.5 text-sm text-background">{t("crash.reload")}</button>
      <pre className="w-full whitespace-pre-wrap break-words rounded-lg border border-border p-4 text-xs text-destructive">{error instanceof Error ? error.stack || error.message : String(error)}</pre>
    </main>
  );
}
