import { supportsMemorySummary, type RuntimeCommand } from "@qone/protocol";
import { runtimeError, runtimeErrorInfo } from "../runtime-localization";
import type { runtimeCommandServices } from "../index.js";

type MemoryCommand = Extract<RuntimeCommand, { type: `memory.${string}` }>;

/** Settings → Memory commands. Every write answers with the new state, then wakes background memory. */
export async function handleMemoryCommand(cmd: MemoryCommand, services: ReturnType<typeof runtimeCommandServices>): Promise<void> {
  try {
    const store = services.memory.store;
    let refresh = cmd.type !== "memory.get";
    if (cmd.type === "memory.enabled.set") {
      services.preferencesRepo.set("memory.enabled", cmd.enabled);
      // The memory tool only exists while memory is on, so sessions rebuild their tool set.
      if (store.setEnabled(cmd.enabled)) await services.adapter.invalidateSessions();
    } else if (cmd.type === "memory.model.set") {
      if (cmd.modelId !== null) {
        const model = services.modelConfigRepo.list().find(config => config.id === cmd.modelId);
        if (!model || !supportsMemorySummary(model)) throw runtimeError("memory.model_unavailable");
      }
      // Effort is read on the next completion; changing it needs neither new weights nor a history scan.
      refresh = (services.memory.modelSelection.modelId ?? null) !== cmd.modelId;
      // Publish the selection atomically: no stale effort when switching models or resetting to auto.
      services.settingsFile.update<Record<string, unknown>>("preferences", (prefs = {}) => {
        if (cmd.modelId) prefs["memory.model"] = cmd.modelId;
        else delete prefs["memory.model"];
        if (cmd.modelId && cmd.thinking) prefs["memory.thinking"] = cmd.thinking;
        else delete prefs["memory.thinking"];
        return prefs;
      });
      if (refresh) services.localLlm.refreshWarmModel(cmd.modelId ?? undefined);
    } else if (cmd.type === "memory.note.save") {
      const workspace = cmd.preference?.workspaceId;
      if (workspace && !services.workspaceRepo.get(workspace)) throw runtimeError("memory.workspace_unavailable");
      store.saveNote(cmd.content, { id: cmd.id, preference: cmd.preference });
    } else if (cmd.type === "memory.preference.edit") {
      const workspace = cmd.value?.preference.workspaceId;
      if (workspace && !services.workspaceRepo.get(workspace)) throw runtimeError("memory.workspace_unavailable");
      services.memory.editAutomaticPreference(cmd.id, cmd.value);
    } else if (cmd.type === "memory.note.delete") store.deleteNote(cmd.id);
    else if (cmd.type === "memory.summary.delete") store.forgetSummary(cmd.id);
    else if (cmd.type === "memory.experience.delete") services.memory.deleteExperience(cmd.workspaceId, cmd.slug);
    services.send({ type: "memory.state", requestId: cmd.requestId, state: services.memory.state() });
    if (refresh) {
      if (cmd.type === "memory.model.set") void services.memory.refreshAfterSelection();
      else void services.memory.refresh();
    }
  } catch (error) {
    services.send({ type: "error", requestId: cmd.requestId, ...runtimeErrorInfo(error) });
  }
}
