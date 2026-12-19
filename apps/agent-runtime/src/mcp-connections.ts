import { mcpCredentialKeys, type McpServerInfo, type RuntimeCommand } from "@qone/protocol";
import { McpAccountLoginRequiredError, type McpServerConfig } from "@qone/mcp";
import { runtimeErrorInfo } from "./runtime-localization";
import type { runtimeCommandServices } from "./index";

type Services = ReturnType<typeof runtimeCommandServices>;
type Restored = Extract<RuntimeCommand, { type: "mcp.credentials.restored" }>;
const pending = new Map<string, (reply: Restored) => void>();
const queuedDiscovery = new Map<string, object>();
let discoveryQueue: Promise<void> = Promise.resolve();

/** A burst of cached registrations changes one directory, not one directory per server. */
export function batchMcpChange(notify: () => void) {
  let queued = false;
  return () => {
    if (queued) return;
    queued = true;
    queueMicrotask(() => { queued = false; notify(); });
  };
}

/** Registration itself publishes connection and catalog changes via the manager callbacks. */
export async function registerMcp(config: McpServerInfo, services: Services): Promise<void> {
  if (services.mcp.register(config)) return;
  const ticket = {};
  queuedDiscovery.set(config.id, ticket);
  const discover = async () => {
    try {
      if (queuedDiscovery.get(config.id) !== ticket || !services.mcp.isRegistered(config) || services.permissionRepo.get(`mcp:${config.id}`, "mcp.connect") !== "allow") return;
      await services.mcp.discover(config);
      await services.refreshCustomTools();
    } catch (error) { services.log.warn("MCP tool discovery failed", { serverId: config.id, err: String(error) }); }
    finally {
      if (queuedDiscovery.get(config.id) === ticket) queuedDiscovery.delete(config.id);
      services.send({ type: "mcp.list", servers: mcpServerList(services) });
    }
  };
  if (config.command) discoveryQueue = discoveryQueue.then(discover, discover);
  else void discover();
}

export function acknowledgeMcpCredentials(reply: Restored) { pending.get(reply.requestId)?.(reply); }

/** Reads stored secrets through the desktop's native channel; the GUI never sees them. */
export function requestStoredSecrets(send: Services["send"], serverId: string, keys: string[], signal?: AbortSignal): Promise<Record<string, string>> {
  const requestId = crypto.randomUUID();
  return new Promise<Record<string, string>>((resolve, reject) => {
    const finish = (error?: Error, values: Record<string, string> = {}) => {
      clearTimeout(timer); pending.delete(requestId); signal?.removeEventListener("abort", abort);
      error ? reject(error) : resolve(values);
    };
    const abort = () => finish(signal?.reason ?? new Error("MCP credential restore cancelled"));
    const timer = setTimeout(() => finish(new Error("MCP credential storage did not respond")), 15_000);
    pending.set(requestId, reply => reply.ok ? finish(undefined, reply.values) : finish(new Error("Stored MCP credentials could not be read")));
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) { abort(); return; }
    try { send({ type: "mcp.credentials.request", requestId, serverId, keys }); }
    catch { finish(new Error("MCP credential storage is unavailable")); }
  });
}

/** Runs inside the manager's connection flight, before resolving any secret references. */
export async function restoreMcpCredentials(config: McpServerConfig, services: Pick<Services, "send" | "runtimeSecrets" | "mcp">, signal: AbortSignal) {
  const allKeys = mcpCredentialKeys(config);
  for (const key of allKeys) {
    const value = services.runtimeSecrets.get(key);
    if (value !== undefined) applyMcpCredential(config, key, value, services);
  }
  const keys = allKeys.filter(key => !services.runtimeSecrets.has(key));
  if (!keys.length) return;
  const values = await requestStoredSecrets(services.send, config.id, keys, signal);
  signal.throwIfAborted();
  // Requested order restores the OAuth client before tokens. A newer in-memory value wins.
  for (const key of keys) {
    const value = values[key];
    if (value === undefined || services.runtimeSecrets.has(key)) continue;
    applyMcpCredential(config, key, value, services);
  }
}

export function applyMcpCredential(config: McpServerConfig, key: string, value: string, services: Pick<Services, "mcp" | "runtimeSecrets">) {
  if (key === `mcp.oauth:${config.id}.client`) services.mcp.restoreHostedCredential(config, "client", value);
  else if (key === `mcp.oauth:${config.id}.tokens`) services.mcp.restoreHostedCredential(config, "tokens", value);
  else if (key === (config.oauth?.tokenSecretKey ?? `mcp.oauth:${config.id}`)) services.mcp.setAccessToken(config.id, value);
  services.runtimeSecrets.set(key, value);
}

export function mcpServerList(services: Pick<Services, "mcp" | "mcpServerRepo" | "pendingMcpAuthRequests">): McpServerInfo[] {
  return services.mcpServerRepo.list().map(server => ({ ...server, connected: services.mcp.isConnected(server.id), available: services.mcp.isAvailable(server.id),
    connecting: services.mcp.isConnecting(server.id) || (!server.disabled && services.mcp.isRegistered(server) && queuedDiscovery.has(server.id)) || services.pendingMcpAuthRequests.has(server.id), toolCount: services.mcp.toolCount(server.id) }));
}

export async function handleOAuthComplete(serverId: string, token: string | undefined, services: Services) {
  const servers = services.mcpServerRepo.list();
  const config = servers.find((server) => server.id === serverId);
  const tokenKey = config?.oauth?.tokenSecretKey;
  if (token) {
    const key = tokenKey ?? `mcp.oauth:${serverId}`;
    services.runtimeSecrets.set(key, token);
    services.send({ type: "mcp.oauth.token", requestId: "oauth-callback", serverId, key, accessToken: token });
  }
  // 共享 tokenSecretKey 的服务在一次授权完成后统一重连。
  const targets = servers.filter((server) => !server.disabled && (server.id === serverId || (tokenKey && server.oauth?.tokenSecretKey === tokenKey)));
  for (const target of targets) {
    await services.mcp.disconnect(target.id);
    try {
      await connectMcp(target, services);
    } catch (error) {
      services.log.warn("MCP OAuth reconnect failed", { serverId: target.id, err: String(error) });
      const requestId = services.pendingMcpAuthRequests.get(target.id);
      if (requestId) services.send({ type: "error", requestId, ...runtimeErrorInfo(error) });
      services.pendingMcpAuthRequests.delete(target.id);
    }
  }
}

export function handleOAuthTokenRefreshed(
  config: McpServerConfig,
  credential: string,
  services: Pick<Services, "mcp" | "mcpServerRepo" | "runtimeSecrets" | "send">,
) {
  const key = config.oauth?.tokenSecretKey ?? `mcp.oauth:${config.id}`;
  services.runtimeSecrets.set(key, credential);
  if (config.oauth?.tokenSecretKey) {
    for (const sibling of services.mcpServerRepo.list()) {
      if (sibling.id !== config.id && sibling.oauth?.tokenSecretKey === key) services.mcp.setAccessToken(sibling.id, credential);
    }
  }
  services.send({ type: "mcp.oauth.token", requestId: "oauth-refresh", serverId: config.id, key, accessToken: credential });
}

export function handleOAuthTargetChanged(
  config: McpServerConfig,
  services: Pick<Services, "mcpServerRepo" | "runtimeSecrets" | "send">,
) {
  const stillUsed = new Set(services.mcpServerRepo.list().filter((server) => server.id !== config.id).flatMap((server) => mcpCredentialKeys(server)));
  for (const key of [config.oauth?.tokenSecretKey ?? `mcp.oauth:${config.id}`, `mcp.oauth:${config.id}.client`, `mcp.oauth:${config.id}.tokens`]) {
    if (stillUsed.has(key)) continue;
    services.runtimeSecrets.delete(key);
    services.send({ type: "mcp.oauth.invalidated", serverId: config.id, key });
  }
}

/** Automatic connections never launch a login; user connections try restored credentials first. */
export async function connectMcp(config: McpServerInfo, services: Services, requestId?: string, reconnect = false) {
  const current = () => services.mcpServerRepo.list().find(server => server.id === config.id);
  try {
    try {
      const tools = await services.mcp.connect(config, { reconnect });
      services.pendingMcpAuthRequests.delete(config.id);
      await services.refreshCustomTools();
      services.send({ type: "mcp.connected", serverId: config.id, toolCount: tools.length });
      return;
    } catch (error) {
      if (!(error instanceof McpAccountLoginRequiredError) || !requestId || current()?.disabled || !current()) throw error;
      if (services.pendingMcpAuthRequests.has(config.id)) return;
      const tokenKey = config.oauth?.tokenSecretKey;
      // 共享 tokenSecretKey 的多个服务只发起一次浏览器授权，成功后由 onOAuthComplete 统一重连。
      if (tokenKey && services.mcpServerRepo.list().some(server => server.id !== config.id && server.oauth?.tokenSecretKey === tokenKey && services.pendingMcpAuthRequests.has(server.id))) return;
      services.pendingMcpAuthRequests.set(config.id, requestId);
      if (config.authMode === "github-device") {
        const { device } = await services.mcp.connectGitHub(config);
        if (services.pendingMcpAuthRequests.get(config.id) !== requestId) return;
        services.send({ type: "mcp.github.device", serverId: config.id, userCode: device.userCode, verificationUri: device.verificationUri, expiresAt: device.expiresAt });
        void device.completion.catch(error => {
          if (services.pendingMcpAuthRequests.get(config.id) !== requestId) return;
          services.pendingMcpAuthRequests.delete(config.id);
          services.send({ type: "error", requestId, ...runtimeErrorInfo(error) });
          services.send({ type: "mcp.list", servers: mcpServerList(services) });
        });
        return;
      }
      if (config.authMode !== "oauth" && !config.oauth) throw error;
      const authorization = await services.mcp.beginOAuth(config);
      if (services.pendingMcpAuthRequests.get(config.id) !== requestId) return;
      if (!authorization) {
        const tools = await services.mcp.connect(config);
        services.pendingMcpAuthRequests.delete(config.id);
        await services.refreshCustomTools();
        services.send({ type: "mcp.connected", serverId: config.id, toolCount: tools.length });
        return;
      }
      services.send({ type: "mcp.oauth.authorization", requestId, serverId: config.id, ...authorization });
      setTimeout(() => {
        if (services.pendingMcpAuthRequests.get(config.id) !== requestId) return;
        services.pendingMcpAuthRequests.delete(config.id);
        services.send({ type: "error", requestId, message: "MCP account login timed out" });
        services.send({ type: "mcp.list", servers: mcpServerList(services) });
      }, 10 * 60_000).unref();
    }
  } catch (error) {
    if (services.pendingMcpAuthRequests.get(config.id) === requestId) services.pendingMcpAuthRequests.delete(config.id);
    throw error;
  } finally { services.send({ type: "mcp.list", servers: mcpServerList(services) }); }
}
