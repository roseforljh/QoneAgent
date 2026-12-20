import { rm } from "node:fs/promises";
import os from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { createLogger } from "@qone/shared";
import { ModelConfigRepo } from "@qone/database";
import { LOCAL_LLM_PROVIDER_ID, localLlmCatalog, type LocalLlmCommand, type LocalLlmEvent, type LocalLlmStatus } from "@qone/protocol";
import { runtimeError } from "../runtime-localization.js";
import { ensureEngine } from "./engine.js";
import { localModelConfig } from "./provider.js";
import { loadingModel, onLocalServerChange, runningModel, setWarmModel, stopLocalServer } from "./server.js";
import { downloadModel, installedModels, localRoot, weightPath } from "./weights.js";

const supported = process.platform === "win32" && process.arch === "x64";

const log = createLogger("local-llm");

/** Chat takes precedence over the title/memory selection. Never guess from installed weights. */
export function warmTarget(chat: string | undefined, background: string | undefined, installed: readonly string[]) {
  return installed.find(id => id === chat) ?? installed.find(id => `${LOCAL_LLM_PROVIDER_ID}/${id}` === background);
}

/** Local entries are derived from installed weights, never persisted with merchant credentials. */
export class RuntimeModelRepo extends ModelConfigRepo {
  override list() {
    const saved = super.list().filter(item => item.provider !== LOCAL_LLM_PROVIDER_ID);
    return supported ? [...saved, ...installedModels().map(localModelConfig)] : saved;
  }
}

export class LocalLlmService {
  private install?: AbortController;
  private progress?: LocalLlmStatus["progress"];
  private error?: string;

  private selected?: string;
  private requested?: string;
  private booting = true;
  private readonly shutdown = new AbortController();
  private switchTimer?: ReturnType<typeof setTimeout>;

  constructor(private send: (event: LocalLlmEvent) => void, private refreshModels: () => Promise<void>,
    private backgroundModel: () => string | undefined) {
    onLocalServerChange(() => this.publish());
  }

  /** Let first paint finish, then stagger cold startup. Explicit requests never wait on these delays. */
  async start(warmVoice?: () => Promise<void>) {
    const options = { signal: this.shutdown.signal, ref: false };
    try {
      await delay(1200, undefined, options);
      if (warmVoice) await warmVoice();
      await delay(1500, undefined, options);
      this.booting = false;
      this.refreshWarmModel();
    } catch (error) {
      if (!options.signal.aborted) log.warn("local startup failed", { err: String(error) });
    }
  }

  refreshWarmModel() {
    if (this.booting || !supported || this.shutdown.signal.aborted) return;
    const id = warmTarget(this.selected, this.backgroundModel(), installedModels().map(item => item.id));
    if (this.requested === id) return;
    this.requested = id;
    void setWarmModel(id).catch(error => log.warn("local model warmup unavailable", { model: id, err: String(error) }));
  }

  private publish(requestId?: string) {
    this.send({ type: "localLlm.status", requestId, status: {
      supported, ramGB: Math.round(os.totalmem() / 1024 ** 3), installed: installedModels().map(model => model.id),
      loading: loadingModel(), running: runningModel(), progress: this.progress, error: this.error,
    } });
  }

  async handle(cmd: LocalLlmCommand) {
    if (cmd.action === "select") {
      this.selected = cmd.modelId;
      clearTimeout(this.switchTimer);
      if (!this.booting) this.switchTimer = setTimeout(() => this.refreshWarmModel(), 350).unref();
      return;
    }
    if (cmd.action !== "status") this.error = undefined;
    try {
      switch (cmd.action) {
        case "status": break;
        case "cancel": this.install?.abort(); break;
        case "unload":
          stopLocalServer();
          // Remember the current selection so status updates cannot undo an explicit unload.
          this.requested = warmTarget(this.selected, this.backgroundModel(), installedModels().map(item => item.id));
          break;
        case "delete": {
          const model = localLlmCatalog.find(item => item.id === cmd.modelId);
          if (!model) throw runtimeError("localLlm.missing");
          if (this.progress?.modelId === model.id) throw runtimeError("localLlm.busy");
          if (runningModel() === model.id || loadingModel() === model.id) stopLocalServer();
          await rm(weightPath(model), { force: true, maxRetries: 3 });
          await this.refreshModels();
          this.refreshWarmModel();
          break;
        }
        case "install": {
          if (this.install) throw runtimeError("localLlm.busy");
          const model = localLlmCatalog.find(item => item.id === cmd.modelId);
          if (!model) throw runtimeError("localLlm.missing");
          const { signal } = this.install = new AbortController();
          const update = (stage: "engine" | "model" | "verify", received: number, total = model.bytes as number) => {
            this.progress = { modelId: model.id, stage, received, total };
            this.publish();
          };
          try {
            update("engine", 0, 0);
            await ensureEngine(localRoot(), signal, (received, total) => update("engine", received, total));
            if (!installedModels().some(item => item.id === model.id)) {
              await downloadModel(model, weightPath(model), signal, update);
            }
            await this.refreshModels();
            this.refreshWarmModel();
          } catch (error) {
            if (!signal.aborted) throw error;
          } finally {
            this.install = undefined;
            this.progress = undefined;
          }
        }
      }
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
    }
    this.publish(cmd.requestId);
  }

  dispose() {
    this.shutdown.abort();
    clearTimeout(this.switchTimer);
    this.install?.abort();
    onLocalServerChange(() => {});
    stopLocalServer(true);
  }
}
