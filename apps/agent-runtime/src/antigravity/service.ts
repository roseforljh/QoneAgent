import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  AntigravityAuthMethodInfo,
  AntigravityConfig,
  AntigravityModelOption,
  AntigravityProgressInfo,
  AntigravityQuotaInfo,
  AntigravityStatusInfo,
  ModelConfigInfo,
} from "@qone/protocol";
import { ANTIGRAVITY_PROVIDER_ID, antigravityContextWindow } from "@qone/protocol";
import type { ModelConfigRepo, PreferencesRepo } from "@qone/database";
import { createLogger } from "@qone/shared";
import {
  AntigravityAcpClient,
  isAcpAuthRequiredError,
  parseAcpConfigOptions,
} from "./acp-client.js";
import { AntigravityAcpRuntime, type AcpSessionStore, type AntigravityRuntimeHooks } from "./acp-runtime.js";
import {
  compareSemver,
  fetchAntigravityManifest,
  installLatestAntigravity,
  readInstalledAntigravityVersion,
  resolveAntigravityBinary,
} from "./installer.js";
import { queryAntigravityCredits, queryAntigravityUsage } from "./quota.js";

const log = createLogger("antigravity-service");
const CONFIG_PREF_KEY = "antigravity.config";
const SNAPSHOT_PREF_KEY = "antigravity.snapshot";
const QUOTA_SNAPSHOT_PREF_KEY = "antigravity.quota.snapshot";
const STATUS_CACHE_TTL_MS = 300_000;
const STATUS_BG_REFRESH_MS = 60_000;
const QUOTA_FRESH_TTL_MS = 60_000;
const CREDITS_CACHE_TTL_MS = 600_000;

/** 从官方 `agy acp --log-file` 输出中提取当前认证邮箱（取最后一条匹配记录）。 */
export function parseEmailFromAcpLog(logContent: string): string | undefined {
  let matched: string | undefined;
  for (const line of logContent.split(/\r?\n/)) {
    const authMatch = line.match(/authenticated successfully as\s+([^\s,;]+@[^\s,;]+)/i)
      ?? line.match(/applyAuthResult:[^\n]*\bemail=([^\s,;]+@[^\s,;]+)/i);
    if (authMatch?.[1]) matched = authMatch[1].trim();
  }
  return matched;
}

export interface AntigravityServiceDeps {
  preferencesRepo: PreferencesRepo;
  modelConfigRepo: ModelConfigRepo;
  hooks: AntigravityRuntimeHooks;
  onModelsChanged: (configs: ModelConfigInfo[]) => Promise<void>;
  onProgress: (progress: AntigravityProgressInfo) => void;
  onStatusChanged?: (status: AntigravityStatusInfo) => void;
  onQuotaChanged?: (quota: AntigravityQuotaInfo) => void;
  sessionStore?: AcpSessionStore;
  systemPrompt?: () => string;
  fetchImpl?: typeof fetch;
}

/**
 * Antigravity (Google 订阅) 后端总控服务：
 * 负责官方 CLI 检测、实时版本对比、一键安装/更新、官方登录、动态模型同步与 ACP 会话运行时。
 */
export class AntigravityService {
  readonly runtime: AntigravityAcpRuntime;
  private readonly deps: AntigravityServiceDeps;
  private lastStatus: AntigravityStatusInfo | undefined;
  private statusInFlight: Promise<AntigravityStatusInfo> | undefined;
  private lastQuota: AntigravityQuotaInfo | undefined;
  private quotaInFlight: Promise<AntigravityQuotaInfo> | undefined;
  private lastCreditsFetchedAt = 0;
  private creditsInFlight: Promise<void> | undefined;
  private installLock: Promise<{ binaryPath: string; version: string }> | undefined;

  constructor(deps: AntigravityServiceDeps) {
    this.deps = deps;
    this.lastStatus = this.loadSnapshot();
    this.lastQuota = this.loadQuotaSnapshot();
    this.runtime = new AntigravityAcpRuntime({
      hooks: deps.hooks,
      resolveBinary: async () => {
        const config = this.getConfig();
        const found = await resolveAntigravityBinary(config.binaryPath);
        if (!found) throw new Error("Antigravity CLI (agy) is not installed. Install it from Settings > Configuration.");
        return found;
      },
      getSandbox: () => this.getConfig().sandbox,
      store: deps.sessionStore,
      systemPrompt: deps.systemPrompt,
    });
  }

  /** 启动后静默预热状态与额度缓存，不阻塞应用主流程。 */
  warmUp(): void {
    void this.refreshStatusNow({ checkUpdate: true, probeModels: true })
      .then((status) => {
        this.deps.onStatusChanged?.(status);
        if (status.installed && status.authenticated && status.config.enabled) {
          void this.refreshQuotaNow()
            .then((quota) => this.deps.onQuotaChanged?.(quota))
            .catch(() => undefined);
        }
      })
      .catch(() => undefined);
  }

  private loadQuotaSnapshot(): AntigravityQuotaInfo | undefined {
    const saved = this.deps.preferencesRepo.get<AntigravityQuotaInfo>(QUOTA_SNAPSHOT_PREF_KEY);
    if (!saved || typeof saved !== "object" || !Array.isArray(saved.buckets)) return undefined;
    return saved;
  }

  private saveQuotaSnapshot(quota: AntigravityQuotaInfo): void {
    this.lastQuota = quota;
    this.deps.preferencesRepo.set(QUOTA_SNAPSHOT_PREF_KEY, quota);
  }

  private loadSnapshot(): AntigravityStatusInfo | undefined {
    const saved = this.deps.preferencesRepo.get<AntigravityStatusInfo>(SNAPSHOT_PREF_KEY);
    if (!saved || typeof saved !== "object" || typeof saved.installed !== "boolean") return undefined;
    return {
      ...saved,
      config: this.getConfig(),
    };
  }

  private saveSnapshot(status: AntigravityStatusInfo): void {
    this.lastStatus = status;
    this.deps.preferencesRepo.set(SNAPSHOT_PREF_KEY, status);
  }

  getConfig(): AntigravityConfig {
    const raw = this.deps.preferencesRepo.get<Partial<AntigravityConfig>>(CONFIG_PREF_KEY);
    return {
      enabled: raw?.enabled === true,
      binaryPath: typeof raw?.binaryPath === "string" && raw.binaryPath.trim() ? raw.binaryPath.trim() : undefined,
      sandbox: raw?.sandbox === true,
    };
  }

  private saveConfig(config: AntigravityConfig): AntigravityConfig {
    const normalized: AntigravityConfig = {
      enabled: Boolean(config.enabled),
      ...(config.binaryPath?.trim() ? { binaryPath: config.binaryPath.trim() } : {}),
      sandbox: Boolean(config.sandbox),
    };
    this.deps.preferencesRepo.set(CONFIG_PREF_KEY, normalized);
    return normalized;
  }

  async getStatus(options: { checkUpdate?: boolean; probeModels?: boolean; force?: boolean } = {}): Promise<AntigravityStatusInfo> {
    const config = this.getConfig();
    const cached = this.lastStatus;
    const age = cached ? Date.now() - cached.lastCheckedAt : Number.POSITIVE_INFINITY;

    // 非强制刷新优先直接返回热缓存，过期超过 60s 时转后台静默刷新并推送更新，避免每次打开设置卡顿。
    if (!options.force && cached && age < STATUS_CACHE_TTL_MS) {
      const currentBinary = await resolveAntigravityBinary(config.binaryPath);
      const binaryStable = Boolean(currentBinary) === cached.installed && currentBinary === cached.binaryPath;
      if (binaryStable) {
        const synced: AntigravityStatusInfo = { ...cached, config };
        this.lastStatus = synced;
        if (age >= STATUS_BG_REFRESH_MS && !this.statusInFlight) {
          void this.refreshStatusNow({ checkUpdate: options.checkUpdate, probeModels: options.probeModels })
            .then((fresh) => this.deps.onStatusChanged?.(fresh))
            .catch(() => undefined);
        }
        return synced;
      }
    }

    return this.refreshStatusNow(options);
  }

  private async refreshStatusNow(options: { checkUpdate?: boolean; probeModels?: boolean } = {}): Promise<AntigravityStatusInfo> {
    if (this.statusInFlight) return this.statusInFlight;
    const operation = (async (): Promise<AntigravityStatusInfo> => {
      const config = this.getConfig();
      const binaryPath = await resolveAntigravityBinary(config.binaryPath);
      const installed = Boolean(binaryPath);

      // 并行执行版本读取、官方更新清单查询与 ACP 状态探测，大幅缩短冷探测耗时。
      const [installedVersion, manifestResult, probeResult] = await Promise.all([
        binaryPath ? readInstalledAntigravityVersion(binaryPath) : Promise.resolve(undefined),
        options.checkUpdate !== false
          ? fetchAntigravityManifest(this.deps.fetchImpl)
              .then((manifest) => ({ version: manifest.version, error: undefined as string | undefined }))
              .catch((error) => ({ version: this.lastStatus?.latestVersion, error: error instanceof Error ? error.message : String(error) }))
          : Promise.resolve({ version: this.lastStatus?.latestVersion, error: undefined as string | undefined }),
        installed && options.probeModels !== false && binaryPath
          ? this.probeAcp(binaryPath, config.sandbox)
          : Promise.resolve(undefined),
      ]);

      const latestVersion = manifestResult.version;
      const updateCheckError = manifestResult.error;
      const updateAvailable = Boolean(
        installed
        && latestVersion
        && (!installedVersion || compareSemver(latestVersion, installedVersion) > 0),
      );

      let authenticated = this.lastStatus?.authenticated ?? false;
      let authError: string | undefined;
      let canLogout = this.lastStatus?.canLogout ?? false;
      let planTier = this.lastStatus?.planTier;
      let email = this.lastStatus?.email ?? this.lastQuota?.email;
      let authMethods: AntigravityAuthMethodInfo[] = this.lastStatus?.authMethods ?? [];
      let models: AntigravityModelOption[] = this.lastStatus?.models ?? this.savedModelsFromRepo();
      let currentModelId = this.lastStatus?.currentModelId;

      if (!installed) {
        authenticated = false;
        canLogout = false;
        planTier = undefined;
        email = undefined;
        authMethods = [];
        models = [];
        currentModelId = undefined;
      } else if (probeResult) {
        authenticated = probeResult.authenticated;
        authError = probeResult.authError;
        canLogout = probeResult.canLogout;
        planTier = probeResult.planTier;
        if (probeResult.email) email = probeResult.email;
        authMethods = probeResult.authMethods;
        if (probeResult.authenticated) {
          models = probeResult.models;
          currentModelId = probeResult.currentModelId;
        } else {
          models = [];
          currentModelId = undefined;
          email = undefined;
        }
      }

      const status: AntigravityStatusInfo = {
        installed,
        binaryPath,
        installedVersion,
        latestVersion,
        updateAvailable,
        ...(updateCheckError ? { updateCheckError } : {}),
        authenticated,
        ...(authError ? { authError } : {}),
        canLogout,
        ...(planTier ? { planTier } : {}),
        ...(email ? { email } : {}),
        authMethods,
        models,
        ...(currentModelId ? { currentModelId } : {}),
        config,
        lastCheckedAt: Date.now(),
      };
      this.saveSnapshot(status);
      // 探测到的官方模型列表若与数据库不一致（例如 Google 轮换新模型），自动落库并通知前端同步，避免运行时报 configured model not found。
      if (config.enabled && authenticated && models.length > 0 && this.modelsDifferFromRepo(models)) {
        await this.syncModelsToRepo(models, true);
      }
      return status;
    })();
    this.statusInFlight = operation;
    try {
      return await operation;
    } finally {
      if (this.statusInFlight === operation) this.statusInFlight = undefined;
    }
  }

  async installOrUpdate(requestId: string): Promise<AntigravityStatusInfo> {
    if (this.installLock) {
      await this.installLock;
      return this.getStatus({ checkUpdate: true, probeModels: true });
    }
    const config = this.getConfig();
    const operation = installLatestAntigravity({
      requestId,
      targetPath: config.binaryPath,
      fetchImpl: this.deps.fetchImpl,
      onProgress: (progress) => this.deps.onProgress(progress),
      beforeReplace: async () => {
        await this.runtime.disposeAll();
      },
    });
    this.installLock = operation;
    try {
      await operation;
    } finally {
      if (this.installLock === operation) this.installLock = undefined;
    }
    const status = await this.getStatus({ checkUpdate: true, probeModels: true, force: true });
    if (status.authenticated && status.config.enabled) {
      await this.syncModelsToRepo(status.models, true);
    }
    return status;
  }

  /** 调用官方 ACP authenticate 触发浏览器登录，绝不触碰或存储任何 OAuth 凭据。 */
  async login(requestId: string, preferredMethodId?: string): Promise<AntigravityStatusInfo> {
    const config = this.getConfig();
    const binaryPath = await resolveAntigravityBinary(config.binaryPath);
    if (!binaryPath) throw new Error("Antigravity CLI (agy) is not installed");

    this.deps.onProgress({ requestId, stage: "authenticating", message: "Starting Google sign-in via official Antigravity CLI..." });
    const client = new AntigravityAcpClient({ binaryPath, cwd: process.cwd(), sandbox: config.sandbox });
    try {
      const init = await client.start();
      // 已登录状态下切换账号时，先走官方 ACP logout 清空旧登录态，再拉起浏览器授权。
      if (this.lastStatus?.authenticated && init.agentCapabilities?.auth?.logout) {
        await this.runtime.disposeAll();
        await client.logout().catch(() => undefined);
      }
      const methods = init.authMethods ?? [];
      const chosen = preferredMethodId
        ?? methods.find((item) => item.id === "oauth-personal")?.id
        ?? methods.find((item) => !item.type || item.type === "agent")?.id
        ?? "oauth-personal";
      await client.authenticate(chosen, 180_000);
    } finally {
      await client.close();
    }
    this.lastQuota = undefined;

    const nextConfig = config.enabled ? config : this.saveConfig({ ...config, enabled: true });
    this.deps.onProgress({ requestId, stage: "syncing", message: "Syncing available Antigravity models..." });
    const status = await this.getStatus({ checkUpdate: false, probeModels: true, force: true });
    if (status.authenticated && nextConfig.enabled) {
      await this.syncModelsToRepo(status.models, true);
    }
    this.deps.onProgress({ requestId, stage: "done" });
    return { ...status, config: nextConfig };
  }

  /** 通过官方 ACP logout 退出当前账号并清理已同步模型与额度缓存。 */
  async logout(requestId: string): Promise<AntigravityStatusInfo> {
    const config = this.getConfig();
    const binaryPath = await resolveAntigravityBinary(config.binaryPath);
    if (!binaryPath) throw new Error("Antigravity CLI (agy) is not installed");

    await this.runtime.disposeAll();
    const client = new AntigravityAcpClient({ binaryPath, cwd: process.cwd(), sandbox: config.sandbox });
    try {
      const init = await client.start();
      if (!init.agentCapabilities?.auth?.logout) {
        throw new Error("Installed Antigravity CLI does not advertise ACP logout capability");
      }
      await client.logout();
    } finally {
      await client.close();
    }

    this.lastQuota = undefined;
    this.lastCreditsFetchedAt = 0;
    const nextConfig = this.saveConfig({ ...config, enabled: false });
    await this.syncModelsToRepo([], false);
    this.deps.onProgress({ requestId, stage: "done" });
    const status = await this.getStatus({ checkUpdate: false, probeModels: true, force: true });
    return { ...status, config: nextConfig };
  }

  async syncModels(requestId: string): Promise<AntigravityStatusInfo> {
    this.deps.onProgress({ requestId, stage: "syncing", message: "Querying models from Antigravity ACP..." });
    const status = await this.getStatus({ checkUpdate: true, probeModels: true, force: true });
    if (status.authenticated && status.config.enabled) {
      await this.syncModelsToRepo(status.models, true);
    }
    this.deps.onProgress({ requestId, stage: "done" });
    return status;
  }

  async configure(patch: { enabled?: boolean; binaryPath?: string | null; sandbox?: boolean }): Promise<AntigravityStatusInfo> {
    const current = this.getConfig();
    const next = this.saveConfig({
      enabled: patch.enabled ?? current.enabled,
      binaryPath: patch.binaryPath === null ? undefined : (patch.binaryPath ?? current.binaryPath),
      sandbox: patch.sandbox ?? current.sandbox,
    });
    if (next.sandbox !== current.sandbox || next.binaryPath !== current.binaryPath) {
      await this.runtime.disposeAll();
    }
    const forceProbe = next.binaryPath !== current.binaryPath || (next.enabled && (!this.lastStatus?.authenticated || !this.lastStatus.models.length));
    const status = await this.getStatus({ checkUpdate: false, probeModels: next.enabled, force: forceProbe });
    if (next.enabled && status.authenticated) {
      await this.syncModelsToRepo(status.models, true);
    } else if (!next.enabled) {
      await this.syncModelsToRepo([], false);
    }
    return status;
  }

  /**
   * 查询官方订阅额度：
   * 非强制请求优先立刻返回热缓存（超过 60s 时后台静默更新并推送）；
   * 强制刷新仅运行单次 `agy -p /usage`，`/credits` 按 10 分钟低频后台更新避免双进程并发争抢。
   */
  async getQuota(force = false): Promise<AntigravityQuotaInfo> {
    const now = Date.now();
    if (!force && this.lastQuota) {
      const age = now - this.lastQuota.fetchedAt;
      if (age >= QUOTA_FRESH_TTL_MS && !this.quotaInFlight) {
        void this.refreshQuotaNow()
          .then((fresh) => this.deps.onQuotaChanged?.(fresh))
          .catch(() => undefined);
      }
      return this.lastQuota;
    }
    return this.refreshQuotaNow();
  }

  private async refreshQuotaNow(): Promise<AntigravityQuotaInfo> {
    if (this.quotaInFlight) return this.quotaInFlight;
    const operation = (async (): Promise<AntigravityQuotaInfo> => {
      const config = this.getConfig();
      const binaryPath = await resolveAntigravityBinary(config.binaryPath);
      if (!binaryPath) {
        return {
          available: false,
          buckets: [],
          fetchedAt: Date.now(),
          error: "Antigravity CLI (agy) is not installed",
        };
      }
      const result = await queryAntigravityUsage(binaryPath);
      const enriched: AntigravityQuotaInfo = {
        ...result,
        ...(this.lastQuota?.credits && !result.credits ? { credits: this.lastQuota.credits } : {}),
        ...(!result.email && this.lastStatus?.email ? { email: this.lastStatus.email } : {}),
        ...(!result.planTier && this.lastStatus?.planTier ? { planTier: this.lastStatus.planTier } : {}),
      };
      this.saveQuotaSnapshot(enriched);
      if (result.email && this.lastStatus && this.lastStatus.email !== result.email) {
        const updated = { ...this.lastStatus, email: result.email };
        this.saveSnapshot(updated);
        this.deps.onStatusChanged?.(updated);
      }
      // AI Credits 变化频率极低，独立在后台按 10 分钟间隔串行刷新，不拖慢主额度返回。
      if (Date.now() - this.lastCreditsFetchedAt >= CREDITS_CACHE_TTL_MS && !this.creditsInFlight) {
        this.creditsInFlight = queryAntigravityCredits(binaryPath)
          .then((credits) => {
            this.lastCreditsFetchedAt = Date.now();
            if (!credits || !this.lastQuota) return;
            const merged: AntigravityQuotaInfo = { ...this.lastQuota, credits };
            this.saveQuotaSnapshot(merged);
            this.deps.onQuotaChanged?.(merged);
          })
          .catch(() => undefined)
          .finally(() => { this.creditsInFlight = undefined; });
      }
      return enriched;
    })();
    this.quotaInFlight = operation;
    try {
      return await operation;
    } finally {
      if (this.quotaInFlight === operation) this.quotaInFlight = undefined;
    }
  }

  private savedModelsFromRepo(): AntigravityModelOption[] {
    return this.deps.modelConfigRepo
      .list()
      .filter((item) => item.provider === ANTIGRAVITY_PROVIDER_ID && item.enabled)
      .map((item) => ({
        id: item.model,
        label: typeof item.config.displayName === "string" && item.config.displayName ? item.config.displayName : item.model,
        thinkingLevels: Array.isArray(item.config.supportedThinkingLevels)
          ? item.config.supportedThinkingLevels as AntigravityModelOption["thinkingLevels"]
          : undefined,
      }));
  }

  private modelsDifferFromRepo(models: readonly AntigravityModelOption[]): boolean {
    const saved = this.deps.modelConfigRepo
      .list()
      .filter((item) => item.provider === ANTIGRAVITY_PROVIDER_ID && item.enabled);
    if (saved.length !== models.length) return true;
    const savedMap = new Map(saved.map((item) => [item.model, item]));
    for (const model of models) {
      const item = savedMap.get(model.id);
      if (!item) return true;
      const displayName = typeof item.config.displayName === "string" ? item.config.displayName : item.model;
      if (displayName !== model.label) return true;
      const prevThinking = Array.isArray(item.config.supportedThinkingLevels) ? item.config.supportedThinkingLevels.join(",") : "";
      const nextThinking = model.thinkingLevels?.join(",") ?? "";
      if (prevThinking !== nextThinking) return true;
    }
    return false;
  }

  private async syncModelsToRepo(models: AntigravityModelOption[], enabled: boolean): Promise<void> {
    const existing = this.deps.modelConfigRepo.list().filter((item) => item.provider === ANTIGRAVITY_PROVIDER_ID);
    const keepIds = new Set(enabled ? models.map((item) => `${ANTIGRAVITY_PROVIDER_ID}/${item.id}`) : []);
    if (enabled) {
      for (const model of models) {
        const id = `${ANTIGRAVITY_PROVIDER_ID}/${model.id}`;
        const prev = existing.find((item) => item.id === id);
        this.deps.modelConfigRepo.upsert({
          id,
          provider: ANTIGRAVITY_PROVIDER_ID,
          model: model.id,
          enabled: true,
          config: {
            ...(prev?.config ?? {}),
            providerApiType: "antigravity-acp",
            apiType: "antigravity-acp",
            baseUrl: "",
            displayName: model.label,
            input: ["text", "image"],
            output: ["text"],
            maxContext: antigravityContextWindow(model.id),
            maxOutput: 65_536,
            thinking: prev?.config?.thinking ?? (model.thinkingLevels?.includes("high") ? "high" : model.thinkingLevels?.[0] ?? "medium"),
            ...(model.thinkingLevels?.length ? { supportedThinkingLevels: model.thinkingLevels } : {}),
          },
        });
      }
    }

    for (const old of existing) {
      if (!keepIds.has(old.id)) {
        this.deps.modelConfigRepo.delete(old.id);
      }
    }

    await this.deps.onModelsChanged(this.deps.modelConfigRepo.list());
  }

  private async probeAcp(binaryPath: string, sandbox: boolean): Promise<{
    authenticated: boolean;
    authError?: string;
    canLogout: boolean;
    planTier?: string;
    email?: string;
    authMethods: AntigravityAuthMethodInfo[];
    models: AntigravityModelOption[];
    currentModelId?: string;
  }> {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "qone-agy-probe-"));
    const logFile = path.join(tempDir, "acp.log");
    const client = new AntigravityAcpClient({
      binaryPath,
      cwd: process.cwd(),
      sandbox,
      extraArgs: ["--log-file", logFile],
    });
    let authMethods: AntigravityAuthMethodInfo[] = [];
    let canLogout = false;
    try {
      const init = await client.start();
      authMethods = init.authMethods ?? [];
      canLogout = Boolean(init.agentCapabilities?.auth?.logout);
      const created = await client.createSession(process.cwd(), []);
      const parsed = parseAcpConfigOptions(created.configOptions);
      const agyMeta = created._meta?.antigravity as { tier?: { name?: string }; email?: string; account?: { email?: string } } | undefined;
      const planTier = typeof agyMeta?.tier?.name === "string" ? agyMeta.tier.name : undefined;
      let email = typeof agyMeta?.email === "string"
        ? agyMeta.email
        : typeof agyMeta?.account?.email === "string"
          ? agyMeta.account.email
          : undefined;
      await client.close();
      if (!email) {
        const logContent = await readFile(logFile, "utf8").catch(() => "");
        email = parseEmailFromAcpLog(logContent);
      }
      return {
        authenticated: true,
        canLogout,
        ...(planTier ? { planTier } : {}),
        ...(email ? { email } : {}),
        authMethods,
        models: parsed.models,
        currentModelId: parsed.currentModelId,
      };
    } catch (error) {
      if (isAcpAuthRequiredError(error)) {
        return { authenticated: false, canLogout, authMethods, models: [] };
      }
      log.warn("antigravity ACP probe failed", { error: String(error) });
      return {
        authenticated: false,
        authError: error instanceof Error ? error.message : String(error),
        canLogout,
        authMethods,
        models: [],
      };
    } finally {
      await client.close();
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}
