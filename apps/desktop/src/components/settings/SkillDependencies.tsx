import { useState } from "react";
import { LoaderCircle } from "lucide-react";
import type { SkillInfo } from "@qone/protocol";
import { CodexIcon } from "../ui/CodexIcon";
import infoIcon from "../../assets/codex-icons/circle-info-light-16.svg";
import wrenchIcon from "../../assets/codex-icons/wrench-light-16.svg";
import sparklesIcon from "../../assets/codex-icons/sparkles-light-16.svg";
import { requestSkillMutation } from "../../store";
import { localizeError } from "../../lib/error-localization";
import { useLocale } from "../../localization";

/** Shown only when a CLI the skill declares is missing: install it, or hand a failure to the agent in a new chat. */
export function SkillDependencies({ skill, onAskAi }: { skill: SkillInfo; onAskAi?: (prompt: string) => boolean }) {
  const { t } = useLocale();
  const [busy, setBusy] = useState(false);
  const [requestError, setRequestError] = useState("");
  const deps = skill.dependencies;
  if (!deps) return null;
  const installing = busy || deps.installing;
  const bins = deps.missing.join(", ");
  const error = requestError || deps.error;
  const install = async () => {
    setBusy(true);
    setRequestError("");
    try { await requestSkillMutation({ type: "skills.dependencies.install", skillId: skill.id }); }
    catch (cause) { setRequestError(localizeError(cause)); }
    finally { setBusy(false); }
  };
  const ask = () => {
    const prompt = t("skills.deps.askPrompt", { name: skill.name, bins, command: deps.command ?? t("skills.deps.noCommand"), error: error ?? "", path: skill.path });
    if (!onAskAi!(prompt)) setRequestError(t("error.projectBeforeChat"));
  };
  return <div className="settings-skill-deps" role="status">
    <p>{installing ? <LoaderCircle className="settings-spin" size={14} /> : <CodexIcon src={infoIcon} className="size-4" />}
      {t(deps.unsupported ? "skills.deps.unsupported" : installing ? "skills.deps.installing" : "skills.deps.missing", { bins })}</p>
    {!deps.unsupported && !installing && <span className="settings-skill-deps-actions">
      <button type="button" className="settings-secondary-action" onClick={() => void install()}><CodexIcon src={wrenchIcon} className="size-4" />{t("skills.deps.install")}</button>
      {error && onAskAi && <button type="button" className="settings-secondary-action" onClick={ask}><CodexIcon src={sparklesIcon} className="size-4" />{t("skills.deps.askAi")}</button>}
    </span>}
    {error && !installing && <p className="settings-skill-error" role="alert">{error}</p>}
  </div>;
}
