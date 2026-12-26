import { acknowledgeMcpCredentials, applyMcpCredential, connectMcp, mcpServerList } from "./mcp-connections";
import { runtimeText, runtimeError, runtimeErrorInfo } from "./runtime-localization";
import { syncClaudeCode } from "./claude-code/sync";
import { resendMcpIcons } from "./mcp-icons";
import { acknowledgeClaudeCredentials } from "./claude-code/credentials";
import { repeatedUserMessageId, mcpCredentialKeys } from "@qone/protocol";
import type { RuntimeCommand, PermissionDecision, MessageAttachmentInfo } from "@qone/protocol";
import { thinkingLevelsForApi, composerRuntimePrompt, parseMcpCommand } from "@qone/protocol";
import path from "node:path";
import { createLocalSkill, createResourceLoader, deleteLocalSkill, installLocalSkill, readLocalSkill, updateLocalSkill } from "./skills.js";
import { installCloudSkill, listCloudSkills } from "./skill-catalog.js";
import { installSkillDependencies, withDependencyStatus } from "./skill-dependencies.js";
import { setBuiltinSkillEnabled, updateBuiltinSkill } from "./builtin-skills/manager.js";
import { containsSecretConfig } from "./secrets.js";
import { configurePodcast } from "./reach-podcast.js";
import { normalizeSubagentConfig } from "./subagents.js";
import { withDeterministicCompactionSnapshot, type SessionCompactionCheckpoint } from "./session-compaction.js";
import { globalInstructionsDirectory, globalInstructionsPath, readGlobalInstructions, writeGlobalInstructions } from "./global-instructions.js";
import type { runtimeCommandServices } from "./index.js";
import { settleFailedGoalRun } from "./goal-policy.js";
import { handleMemoryCommand } from "./memory/memory-commands.js";

/** A conversation turn is starting, running or compacting; a new turn must wait. */
export function sessionHasActiveRun(services: ReturnType<typeof runtimeCommandServices>, sessionId: string): boolean {
  return services.startingRunSessions.has(sessionId) || services.adapter.isRunning(sessionId)
    || services.runRepo.listBySession(sessionId).some((run) => !services.subagentRunRepo.get(run.id) && ["created", "running", "waiting_approval", "paused"].includes(run.status));
}

/** The English message stays stable for internal callers; clients recognise the code. */
export const sessionBusyError = (requestId: string) =>
  ({ type: "error", requestId, message: "session already has an active run", localization: { code: "index.session_busy" } }) as const;

/** 截断指定用户消息及其后的全部回合、子代理、产物与事件，并重置内存中的会话上下文。 */
export async function truncateSessionFromMessage(
  services: ReturnType<typeof runtimeCommandServices>,
  sessionId: string,
  messageId: string,
) {
  const history = services.messageRepo.listMetaBySession(sessionId);
  const index = history.findIndex((message) => message.id === messageId && message.role === "user");
  if (index < 0) throw new Error("user message not found in session");
  const removed = history.slice(index);
  const removedRunIds = new Set(removed.flatMap((message) => message.runId ? [message.runId] : []));
  const childRuns = services.subagentRunRepo.listBySession(sessionId);
  for (let changed = true; changed;) {
    changed = false;
    for (const child of childRuns) if (removedRunIds.has(child.parentRunId) && !removedRunIds.has(child.runId)) {
      removedRunIds.add(child.runId);
      changed = true;
    }
  }
  await services.subagentController.dispose(sessionId, [...removedRunIds]);
  // Pi 内部持有内存对话历史，截断后必须销毁实例以便按数据库历史重建。
  await services.adapter.disposeSession(sessionId);
  // 先落盘事件队列，避免延迟重试把已删除的记录重新写回数据库。
  services.flushEvents({ required: true });
  services.messageRepo.truncateFrom(sessionId, messageId);
  for (const child of childRuns) if (removedRunIds.has(child.runId)) {
    services.subagentPublisher.forget(child.runId);
    if (child.executionSessionId) services.subagentNotificationCoordinator?.dispose(child.executionSessionId);
  }
  await services.generatedArtifacts.removeRuns(sessionId, [...removedRunIds]);
  if (removedRunIds.size > 0) {
    services.eventJournal.prune((event) => event.runId !== undefined && removedRunIds.has(event.runId));
  }
  return { index, kept: history.slice(0, index), removed };
}

/** Installs a skill's declared CLIs, then republishes the list so settings shows the outcome. Never rejects. */
async function installDependencies(file: string, services: ReturnType<typeof runtimeCommandServices>) {
  await installSkillDependencies(file);
  try { services.send({ type: "skills.list", skills: (await createResourceLoader(process.cwd())).skills }); } catch { /* The next list request shows it. */ }
}

export async function handleRuntimeCommand(cmd: RuntimeCommand, services: ReturnType<typeof runtimeCommandServices>): Promise<boolean> {
  switch (cmd.type) {
    case "skills.list": {
      const requestedCwd = cmd.cwd ? path.resolve(cmd.cwd) : process.cwd();
      if (cmd.cwd && !services.workspaceRepo.list().some((workspace) => path.resolve(workspace.path).toLowerCase() === requestedCwd.toLowerCase())) {
        services.send({ type: "error", requestId: cmd.requestId, message: "skills path is outside registered workspaces" });
        return true;
      }
      const { skills } = await createResourceLoader(requestedCwd);
      for (const skill of skills) services.skillRepo.upsert(skill);
      services.send({ type: "skills.list", skills: skills });
      return true;
    }

    case "mcp.credentials.restored":
      acknowledgeMcpCredentials(cmd);
      return true;

    case "claude-code.credentials.saved":
      acknowledgeClaudeCredentials(cmd.requestId, cmd.saved);
      return true;

    case "claude-code.sync": {
      const result = await syncClaudeCode(cmd, services);
      if (cmd.target === "skills" && result.status === "complete") {
        const { skills } = await createResourceLoader(process.cwd());
        for (const skill of skills) services.skillRepo.upsert(skill);
        services.send({ type: "skills.list", skills });
      }
      services.send({ type: "claude-code.synced", requestId: cmd.requestId, result });
      return true;
    }

    case "antigravity.login.cancel":
      services.antigravity.cancelLogin(cmd.requestId);
      return true;
    case "antigravity.login.code":
    case "antigravity.login.plan":
    case "antigravity.login.confirm":
      services.antigravity.submitLoginInput(cmd.requestId, "code" in cmd ? cmd.code : "index" in cmd ? cmd.index : undefined);
      return true;
    case "antigravity.status":
    case "antigravity.install":
    case "antigravity.login":
    case "antigravity.logout":
    case "antigravity.account.switch":
    case "antigravity.account.remove":
    case "antigravity.sync":
    case "antigravity.configure": {
      const ag = services.antigravity;
      const status = cmd.type === "antigravity.status" ? await ag.getStatus(cmd)
        : cmd.type === "antigravity.install" ? await ag.installOrUpdate(cmd.requestId)
        : cmd.type === "antigravity.login" ? await ag.login(cmd.requestId)
        : cmd.type === "antigravity.logout" ? await ag.logout(cmd.requestId)
        : cmd.type === "antigravity.account.switch" ? await ag.switchAccount(cmd.email)
        : cmd.type === "antigravity.account.remove" ? await ag.removeAccount(cmd.email)
        : cmd.type === "antigravity.sync" ? await ag.syncModels(cmd.requestId)
        : await ag.configure({ enabled: cmd.enabled, binaryPath: cmd.binaryPath, sandbox: cmd.sandbox });
      services.send({ type: "antigravity.status", requestId: cmd.requestId, status });
      return true;
    }
    case "antigravity.quota": {
      const quota = await services.antigravity.getQuota(Boolean(cmd.force));
      services.send({ type: "antigravity.quota", requestId: cmd.requestId, quota });
      return true;
    }

    case "global-prompt.get":
      services.send({ type: "global-prompt", requestId: cmd.requestId, content: readGlobalInstructions(), path: globalInstructionsPath(), directory: globalInstructionsDirectory() });
      return true;

    case "global-prompt.set":
      try {
        writeGlobalInstructions(cmd.content);
        await services.adapter.refreshSkills();
        services.send({ type: "global-prompt", requestId: cmd.requestId, content: cmd.content, path: globalInstructionsPath(), directory: globalInstructionsDirectory() });
      } catch (error) {
        services.send({ type: "error", requestId: cmd.requestId, message: runtimeText("index.failed_to_save_qone_md", { p0: String(error) }) });
      }
      return true;

    case "servers.list": case "servers.add": case "servers.update": case "servers.delete": case "servers.test":
    case "servers.move": case "servers.group.create": case "servers.group.rename": case "servers.group.delete":
    case "servers.discover": case "servers.tunnel.close":
    case "server.terminal.open": case "server.terminal.write": case "server.terminal.resize": case "server.terminal.close":
      try {
        await services.servers.handle(cmd);
      } catch (error) {
        services.send({ type: "error", requestId: cmd.requestId, message: error instanceof Error ? error.message : String(error) });
      }
      return true;

    case "schedule.list": case "schedule.save": case "schedule.delete": case "schedule.run":
      try {
        await services.schedules.handle(cmd);
      } catch (error) {
        services.send({ type: "error", requestId: cmd.requestId, ...runtimeErrorInfo(error) });
      }
      return true;

    case "team.state.get": case "team.state.import": case "team.bot.save": case "team.bot.delete":
    case "team.group.create": case "team.group.update": case "team.group.delete": case "team.group.clear":
    case "team.message.send": case "team.run.action":
      try { await services.team.handle(cmd); } catch (error) { services.send({ type: "error", requestId: cmd.requestId, ...runtimeErrorInfo(error) }); }
      return true;
    case "localLlm.manage":
      if (cmd.action === "select" && cmd.modelId) services.memory.yieldLocal();
      await services.localLlm.handle(cmd);
      return true;
    case "voice.status": case "voice.prewarm": case "voice.config.set": case "voice.local.install": case "voice.local.cancel":
    case "voice.local.delete-model": case "voice.local.delete-engine": case "voice.transcribe": case "voice.transcribe.cancel":
      try { await services.voice.handle(cmd); } catch (error) { services.send({ type: "error", requestId: cmd.requestId, message: error instanceof Error ? error.message : String(error) }); }
      return true;

    case "mcp.elicitation.respond":
      // An answer to a request that already ended (server cancelled, tool stopped) has nothing left to do.
      services.elicitations.respond(cmd);
      services.send({ type: "pong", requestId: cmd.requestId });
      return true;

    case "memory.get":
    case "memory.enabled.set":
    case "memory.model.set":
    case "memory.note.save":
    case "memory.note.delete":
    case "memory.preference.edit":
    case "memory.summary.delete":
    case "memory.experience.delete":
      await handleMemoryCommand(cmd, services);
      return true;

    case "stats.get":
    case "stats.record.set":
    case "stats.memoryAccess.set":
      try {
        const stats = services.executionStats;
        if (cmd.type === "stats.record.set") stats.setRecord(cmd.record);
        else if (cmd.type === "stats.memoryAccess.set") stats.setMemoryAccess(cmd.enabled);
        services.send({ type: "stats.state", requestId: cmd.requestId, state: stats.state(cmd.type === "stats.get" ? cmd.range : "today") });
      } catch (error) {
        services.send({ type: "error", requestId: cmd.requestId, ...runtimeErrorInfo(error) });
      }
      return true;

    case "stats.session.get":
      try {
        services.send({ type: "stats.session", requestId: cmd.requestId, sessionId: cmd.sessionId, ...services.executionStats.session(cmd.sessionId) });
      } catch (error) {
        services.send({ type: "error", requestId: cmd.requestId, ...runtimeErrorInfo(error) });
      }
      return true;

    case "skills.cloud.list": {
      const page = await listCloudSkills(cmd.collection, cmd.page, cmd.query);
      services.send({ type: "skills.cloud.list", requestId: cmd.requestId, ...page });
      return true;
    }
    case "skills.builtin.set-enabled": {
      const skill = await setBuiltinSkillEnabled(cmd.skillId, cmd.enabled);
      await services.adapter.refreshSkills();
      services.skillRepo.upsert(skill);
      services.send({ type: "skills.builtin.changed", requestId: cmd.requestId, skill });
      return true;
    }
    case "skills.builtin.update": {
      const result = await updateBuiltinSkill(cmd.skillId);
      await services.adapter.refreshSkills();
      services.skillRepo.upsert(result.skill);
      services.send({ type: "skills.builtin.changed", requestId: cmd.requestId, ...result });
      return true;
    }
    case "skills.cloud.install": {
      const skill = await installCloudSkill(cmd.source, cmd.skillId);
      await services.adapter.refreshSkills();
      services.skillRepo.upsert(skill);
      const installing = installDependencies(skill.path, services);
      services.send({ type: "skills.cloud.installed", requestId: cmd.requestId, skill: withDependencyStatus(skill) });
      void installing;
      return true;
    }
    case "skills.dependencies.install": {
      const skill = (await createResourceLoader(process.cwd())).skills.find((item) => item.id === cmd.skillId && !item.builtin);
      if (!skill) throw runtimeError("skills.skill_not_found", { p0: cmd.skillId });
      await installDependencies(skill.path, services);
      services.send({ type: "skills.dependencies.changed", requestId: cmd.requestId, skill: withDependencyStatus(skill) });
      return true;
    }
    case "skills.delete": {
      await deleteLocalSkill(cmd.skillId);
      services.skillRepo.delete(cmd.skillId);
      await services.adapter.refreshSkills();
      services.send({ type: "skills.deleted", requestId: cmd.requestId, skillId: cmd.skillId });
      return true;
    }
    case "skills.import": {
      const skill = await installLocalSkill(cmd.content);
      await services.adapter.refreshSkills();
      services.skillRepo.upsert(skill);
      const installing = installDependencies(skill.path, services);
      services.send({ type: "skills.imported", requestId: cmd.requestId, skill: withDependencyStatus(skill) });
      void installing;
      return true;
    }
    case "skills.create": {
      const skill = await createLocalSkill(cmd.name, cmd.description, cmd.instructions);
      await services.adapter.refreshSkills();
      services.skillRepo.upsert(skill);
      services.send({ type: "skills.created", requestId: cmd.requestId, skill: skill });
      return true;
    }
    case "skills.read": {
      const detail = await readLocalSkill(cmd.skillId);
      services.send({ type: "skills.content", requestId: cmd.requestId, ...detail });
      return true;
    }
    case "skills.update": {
      const skill = await updateLocalSkill(cmd.skillId, cmd.name, cmd.description, cmd.instructions);
      if (cmd.skillId !== skill.id) services.skillRepo.delete(cmd.skillId);
      await services.adapter.refreshSkills();
      services.skillRepo.upsert(skill);
      services.send({ type: "skills.updated", requestId: cmd.requestId, skill, previousSkillId: cmd.skillId });
      return true;
    }

    case "plugins.list":
      services.send({ type: "plugins.list", plugins: [] });
      return true;

    case "agent.permission-mode.set": {
      services.adapter.setPermissionMode(cmd.sessionId, cmd.permissionMode);
      services.send({ type: "pong", requestId: cmd.requestId });
      return true;
    }

    case "browser.status": {
      await services.browserReady;
      const browser = services.browserSync;
      if (!browser) {
        services.send({ type: "error", requestId: cmd.requestId, message: "browser integration is unavailable" });
        return true;
      }
      services.send({ type: "browser.status", requestId: cmd.requestId, status: browser.status() });
      return true;
    }

    case "reach.channels":
      services.sendReachChannels(cmd.requestId);
      return true;

    case "reach.podcast.configure":
      configurePodcast(cmd.accessToken, cmd.refreshToken);
      services.send({ type: "pong", requestId: cmd.requestId });
      services.sendReachChannels();
      return true;

    case "subagent.list":
      services.sendSubagentConfig(cmd.requestId);
      return true;

    case "subagent.sync":
      services.subagentConfig = normalizeSubagentConfig(cmd.config);
      services.preferencesRepo.set("subagents.config", services.subagentConfig);
      services.sendSubagentConfig(cmd.requestId);
      return true;

    case "subagent.query": {
      const subagent = services.subagentController.query(cmd.runId);
      if (!subagent) {
        services.send({ type: "error", requestId: cmd.requestId, message: `unknown subagent ${cmd.runId}` });
        return true;
      }
      services.send({ type: "subagent.query", requestId: cmd.requestId, subagent: services.subagentPublisher.snapshot(subagent) });
      return true;
    }

    case "subagent.control": {
      try {
        await services.subagentController.control(cmd.runId, cmd.action, cmd.message);
        const subagent = services.subagentController.query(cmd.runId)!;
        services.send({ type: "subagent.controlled", requestId: cmd.requestId, subagent: services.subagentPublisher.snapshot(subagent) });
      } catch (error) {
        services.send({ type: "error", requestId: cmd.requestId, ...runtimeErrorInfo(error) });
      }
      return true;
    }

    case "browser.connect":
      try {
        await services.browserReady;
        const browser = services.browserSync;
        if (!browser) throw new Error("browser integration is unavailable");
        const status = await browser.connect();
        services.send({ type: "browser.status", requestId: cmd.requestId, status: status });
      } catch {
        // Browser failures already update the integration status. Avoid showing
        // the same error a second time in the page-wide banner.
        const browser = services.browserSync;
        if (browser) services.send({ type: "browser.status", requestId: cmd.requestId, status: browser.status() });
        else services.send({ type: "error", requestId: cmd.requestId, message: "browser integration is unavailable" });
      }
      return true;

    case "browser.open":
      try {
        await services.browserReady;
        const browser = services.browserSync;
        if (!browser) throw new Error("browser integration is unavailable");
        await browser.openUrl(cmd.url);
        services.send({ type: "pong", requestId: cmd.requestId });
      } catch (error) {
        services.send({ type: "error", requestId: cmd.requestId, ...runtimeErrorInfo(error) });
      }
      return true;

    case "browser.current-url":
      try {
        await services.browserReady;
        const browser = services.browserSync;
        if (!browser) throw new Error("browser integration is unavailable");
        const url = await browser.currentUrl();
        services.send({ type: "browser.current-url", requestId: cmd.requestId, url });
      } catch (error) {
        services.send({ type: "error", requestId: cmd.requestId, ...runtimeErrorInfo(error) });
      }
      return true;

    case "douyin.bridge.response":
      services.douyinBridge.handleResponse(cmd);
      return true;

    case "apps.opencli.response":
      services.appOpenCliBridge.handleResponse(cmd);
      return true;

    case "mcp.list":
      resendMcpIcons();
      services.send({ type: "mcp.list", servers: mcpServerList(services) });
      return true;

    case "mcp.connect": {
      const config = { ...cmd.config, disabled: undefined };
      const subjectId = `mcp:${config.id}`;
      services.permissionRepo.ensure(subjectId, "mcp.connect", "ask");
      await services.authorizeCommand(subjectId, "mcp.connect", "mcp.connect", { id: config.id, name: config.name, command: config.command, url: config.url });
      services.mcpConnectionApprovals.set(config.id, config);
      services.mcpServerRepo.upsert(config);
      await connectMcp(config, services, cmd.requestId, cmd.reconnect);
      return true;
    }

    case "mcp.disconnect": {
      // Keeps the configuration, marked disabled so it neither starts with the app nor reconnects.
      const config = services.mcpServerRepo.list().find((server) => server.id === cmd.serverId);
      if (config) services.mcpServerRepo.upsert({ ...config, disabled: true });
      services.pendingMcpAuthRequests.delete(cmd.serverId);
      services.mcpConnectionApprovals.delete(cmd.serverId);
      await services.mcp.disconnect(cmd.serverId);
      await services.refreshCustomTools();
      services.send({ type: "mcp.list", servers: mcpServerList(services) });
      return true;
    }

    case "mcp.delete": {
      const config = services.mcpServerRepo.list().find((server) => server.id === cmd.serverId);
      if (!config) {
        services.send({ type: "error", requestId: cmd.requestId, message: `unknown MCP server ${cmd.serverId}` });
        return true;
      }
      services.mcpConnectionApprovals.delete(cmd.serverId);
      await services.mcp.disconnect(cmd.serverId);
      services.mcp.clearCredentials(cmd.serverId);
      services.pendingMcpAuthRequests.delete(cmd.serverId);
      services.mcpServerRepo.delete(cmd.serverId);
      const stillUsed = new Set(services.mcpServerRepo.list().flatMap((server) => mcpCredentialKeys(server)));
      const removable = mcpCredentialKeys(config).filter((key) => !stillUsed.has(key));
      for (const key of removable) services.runtimeSecrets.delete(key);
      const tokenKey = config.oauth?.tokenSecretKey ?? `mcp.oauth:${cmd.serverId}`;
      if (!stillUsed.has(tokenKey)) await services.adapter.deleteSecret(tokenKey);
      await services.refreshCustomTools();
      services.send({ type: "mcp.list", servers: mcpServerList(services) });
      return true;
    }

    case "mcp.oauth.begin": {
      const config = services.mcpServerRepo.list().find((server) => server.id === cmd.serverId);
      if (!config) throw new Error(`unknown MCP server ${cmd.serverId}`);
      if (config.url && !config.oauth && !config.authMode) config.authMode = "oauth";
      return handleRuntimeCommand({ type: "mcp.connect", requestId: cmd.requestId, config }, services);
    }

    case "mcp.oauth.complete": {
      const config = services.mcpServerRepo.list().find((server) => server.id === cmd.serverId);
      if (!config) throw new Error(`unknown MCP server ${cmd.serverId}`);
      await services.mcp.completeOAuth(config, cmd.code, cmd.state, cmd.iss);
      // completeOAuth emits the token event and reconnects through the same
      // callback for browser redirects and manual code entry.
      return true;
    }

    case "permission.list":
      services.send({ type: "permission.list", rules: services.permissionRepo.list().map((rule) => ({
        subjectId: rule.subjectId,
        permission: rule.permission,
        decision: rule.decision as PermissionDecision,
        updatedAt: rule.updatedAt,
      })) });
      return true;

    case "permission.set": {
      const rule = services.permissionRepo.set(cmd.subjectId, cmd.permission, cmd.decision);
      if (cmd.permission === "mcp.connect") {
        services.mcpConnectionApprovals.delete(cmd.subjectId.slice("mcp:".length));
        await services.refreshCustomTools();
        services.send({ type: "mcp.list", servers: mcpServerList(services) });
      }
      services.send({ type: "permission.updated", rule: {
        subjectId: rule.subjectId,
        permission: rule.permission,
        decision: rule.decision,
        updatedAt: rule.updatedAt,
      } });
      return true;
    }

    case "compaction.settings.set": {
      const preferences = services.adapter.setCompactionPreferences(cmd);
      services.preferencesRepo.set("compaction.settings", preferences);
      services.send({ type: "pong", requestId: cmd.requestId, compaction: preferences });
      return true;
    }

    case "session.compact": {
      await services.ensureModelsReady();
      const session = services.sessionRepo.get(cmd.sessionId);
      const cwd = session?.workspaceId ? services.workspaceRepo.get(session.workspaceId)?.path : undefined;
      if (!session || !cwd) {
        services.send({ type: "error", requestId: cmd.requestId, message: "session workspace not found" });
        return true;
      }
      if (sessionHasActiveRun(services, cmd.sessionId)) {
        services.send(sessionBusyError(cmd.requestId));
        return true;
      }
      const history = services.messageRepo.listMetaBySession(cmd.sessionId);
      if (!history.length) {
        services.send({ type: "error", requestId: cmd.requestId, message: runtimeText("index.there_is_no_session_content_to_compact") });
        return true;
      }
      try {
        const context = await services.adapter.compactSession(cmd.sessionId, cwd, cmd.model);
        // undefined: Antigravity compacted its own context with /compact; Qone's transcript stays whole.
        if (context) try {
          const throughMessageId = history.at(-1)!.id;
          services.settingsRepo.set(`compaction:${cmd.sessionId}`, { throughMessageId, context: withDeterministicCompactionSnapshot(context, { toolCalls: services.toolCallRepo.listBySession(cmd.sessionId), messages: history }) } satisfies SessionCompactionCheckpoint);
          services.messageRepo.pruneCompactedRawMessages(cmd.sessionId, throughMessageId);
        } catch (error) {
          // The SQLite transcript is still intact; discard the unsaved Pi state.
          await services.adapter.disposeSession(cmd.sessionId);
          throw error;
        }
        services.touchSession(cmd.sessionId);
        const marker = { id: cmd.requestId, throughMessageId: history.at(-1)!.id, createdAt: Date.now(), status: "completed" as const, source: "manual" as const };
        services.emit("context.compacted", marker, cmd.sessionId);
        services.flushEvents();
        services.send({ type: "session.compacted", requestId: cmd.requestId, sessionId: cmd.sessionId, marker: marker });
      } catch (error) {
        const marker = { id: cmd.requestId, throughMessageId: history.at(-1)!.id, createdAt: Date.now(), status: "interrupted" as const, source: "manual" as const };
        services.emit("context.compaction.interrupted", marker, cmd.sessionId);
        services.flushEvents();
        services.send({ type: "session.compactionInterrupted", requestId: cmd.requestId, sessionId: cmd.sessionId, marker: marker, message: error instanceof Error ? error.message : String(error) });
      }
      return true;
    }

    case "session.context.get": {
      await services.ensureModelsReady();
      const session = services.sessionRepo.get(cmd.sessionId);
      const cwd = session?.workspaceId ? services.workspaceRepo.get(session.workspaceId)?.path : undefined;
      if (!session || !cwd) {
        services.send({ type: "error", requestId: cmd.requestId, message: "session workspace not found" });
        return true;
      }
      try {
        const usage = await services.adapter.getContextUsage(cmd.sessionId, cwd, cmd.model);
        services.send({ type: "session.context", requestId: cmd.requestId, sessionId: cmd.sessionId, model: cmd.model, ...usage });
      } catch (error) {
        services.send({ type: "error", requestId: cmd.requestId, ...runtimeErrorInfo(error) });
      }
      return true;
    }

    case "model.list":
      // The list is the stored configuration; it never depends on network model
      // metadata. Reply at once and refresh the registry in the background:
      // every command that needs a configured registry awaits it itself.
      services.send({ type: "model.list", configs: services.modelConfigRepo.list() });
      void services.ensureModelsReady().catch((error) => services.log.warn("model configuration refresh failed", { err: String(error) }));
      return true;

    case "model.resolve-metadata": {
      const models = await Promise.all(cmd.models.map(async ({ id, metadata }) => {
        const resolved = await services.settingsMetadataResolver.resolve({ provider: cmd.provider, model: id, config: { apiType: cmd.apiType, baseUrl: cmd.baseUrl, autoMetadata: true, modelMetadata: metadata } });
        // Unknown reasoning support must offer the API format's levels; the resolver only forces "off" because no thinking is configured here.
        const map = resolved.metadata.reasoning === undefined ? undefined : resolved.thinkingLevelMap;
        const google = cmd.apiType === "google" || cmd.apiType === "google-vertex";
        const thinkingLevels = thinkingLevelsForApi(cmd.apiType).filter((level) =>
          google && level === "xhigh" ? Boolean(map?.xhigh) : map?.[level === "none" ? "off" : level] !== null);
        return { id, metadata: resolved.metadata, thinkingLevels, sources: resolved.sources };
      }));
      services.send({ type: "model.metadata-resolved", requestId: cmd.requestId, models: models });
      return true;
    }

    case "model.upsert": {
      if (containsSecretConfig(cmd.config.config)) {
        services.send({ type: "error", requestId: cmd.requestId, message: "model secrets must be stored in Windows Credential Manager" });
        return true;
      }
      const config = services.modelConfigRepo.upsert(cmd.config);
      await services.adapter.configureModels(services.modelConfigRepo.list());
      services.send({ type: "model.updated", requestId: cmd.requestId, config });
      void services.memory.refresh();
      return true;
    }

    case "model.delete":
      services.modelConfigRepo.delete(cmd.id);
      await services.adapter.configureModels(services.modelConfigRepo.list());
      services.send({ type: "model.list", configs: services.modelConfigRepo.list() });
      services.send({ type: "pong", requestId: cmd.requestId });
      return true;

    case "events.replay": {
      const after = cmd.afterSequence ?? -1;
      services.send({
        type: "events.replay",
        events: services.eventJournal.replay(after, cmd.sessionId),
      });
      return true;
    }

    case "secret.set": {
      if (cmd.key === "reach.groq.apiKey" || cmd.key.startsWith("voice.")) {
        services.runtimeSecrets.set(cmd.key, cmd.value);
        services.send({ type: "secret.saved", requestId: cmd.requestId });
        if (cmd.key === "reach.groq.apiKey") services.sendReachChannels();
        return true;
      }
      const changed = services.runtimeSecrets.get(cmd.key) !== cmd.value;
      services.runtimeSecrets.set(cmd.key, cmd.value);
      const configs = services.mcpServerRepo.list().filter(server => mcpCredentialKeys(server).includes(cmd.key));
      for (const config of configs) {
        applyMcpCredential(config, cmd.key, cmd.value, services);
        if (changed) services.mcp.invalidateConnection(config.id);
      }
      if (!configs.length && !cmd.key.startsWith("mcp.env:")) {
        if (cmd.key === "mcp.oauth:mcp-github") services.mcp.setAccessToken("mcp-github", cmd.value);
        else await services.adapter.setSecret(cmd.key, cmd.value);
      }
      services.send({ type: "secret.saved", requestId: cmd.requestId });
      const provider = changed && cmd.key.startsWith("model.apiKey:") && cmd.key.slice("model.apiKey:".length);
      if (provider && (services.memory.modelSelection.modelId?.startsWith(`${provider}/`) ?? true)) void services.memory.refresh();
      return true;
    }

    case "secret.delete": {
      services.runtimeSecrets.delete(cmd.key);
      if (cmd.key.startsWith("voice.")) { services.send({ type: "pong", requestId: cmd.requestId }); return true; }
      for (const config of services.mcpServerRepo.list().filter(server => mcpCredentialKeys(server).includes(cmd.key))) {
        services.mcp.clearCredentials(config.id);
        services.mcp.invalidateConnection(config.id);
      }
      await services.refreshCustomTools();
      await services.adapter.deleteSecret(cmd.key);
      services.send({ type: "pong", requestId: cmd.requestId });
      if (cmd.key === "reach.groq.apiKey") services.sendReachChannels();
      return true;
    }

    case "background-shell.stop": {
      try {
        await services.backgroundShell.stop(cmd.jobId);
        services.send({ type: "pong", requestId: cmd.requestId });
      } catch (error) {
        services.send({ type: "error", requestId: cmd.requestId, ...runtimeErrorInfo(error) });
      }
      return true;
    }

    case "agent.run": {
      await services.ensureModelsReady();
      const s = services.sessionRepo.get(cmd.sessionId);
      if (!s) {
        services.send({ type: "error", requestId: cmd.requestId, message: `unknown session ${cmd.sessionId}` });
        return true;
      }
      if (!s.workspaceId) {
        services.send({ type: "error", requestId: cmd.requestId, message: "select a workspace before running the agent" });
        return true;
      }
      const workspaceCwd = services.workspaceRepo.get(s.workspaceId)?.path;
      if (!workspaceCwd) {
        services.send({ type: "error", requestId: cmd.requestId, message: "session workspace no longer exists" });
        return true;
      }
      let goal = cmd.goal ? services.goalRepo.getBySession(cmd.sessionId) : undefined;
      if (cmd.goal && (!goal || goal.status !== "active")) {
        services.send({ type: "error", requestId: cmd.requestId, message: "goal is not active" });
        return true;
      }
      if (cmd.mcpServerId && (!services.mcp.isAvailable(cmd.mcpServerId) || services.mcp.toolCount(cmd.mcpServerId) === 0)) {
        services.send({ type: "error", requestId: cmd.requestId, message: "selected MCP server is not connected or has no tools" });
        return true;
      }
      if (sessionHasActiveRun(services, cmd.sessionId)) {
        services.send(sessionBusyError(cmd.requestId));
        return true;
      }
      const scheduledRun = cmd.origin === "schedule";
      const userInput = !cmd.goal && !cmd.notice && !cmd.origin;
      if (!scheduledRun) services.backgroundShell.noteRun(cmd.sessionId, { model: cmd.model, permissionMode: cmd.permissionMode, thinking: cmd.thinking, serverIds: cmd.serverIds });
      if (!cmd.notice && !cmd.goalContinuation && !cmd.replaceFromMessageId) {
        cmd.replaceFromMessageId = repeatedUserMessageId(services.messageRepo.listMetaBySession(cmd.sessionId).map(message => ({
          ...message,
          attachments: message.attachments ? JSON.parse(message.attachments) as MessageAttachmentInfo[] : undefined,
        })), { content: cmd.message, attachments: cmd.attachments });
      }
      if (cmd.replaceFromMessageId) {
        services.startingRunSessions.add(cmd.sessionId);
        try {
          await truncateSessionFromMessage(services, cmd.sessionId, cmd.replaceFromMessageId);
        } catch (error) {
          services.send({ type: "error", requestId: cmd.requestId, ...runtimeErrorInfo(error) });
          return true;
        } finally {
          services.startingRunSessions.delete(cmd.sessionId);
        }
      }
      if (!cmd.goal && !scheduledRun) {
        const timer = services.goalContinuationTimers.get(cmd.sessionId);
        if (timer) { clearTimeout(timer); services.goalContinuationTimers.delete(cmd.sessionId); }
        const existingGoal = services.goalRepo.getBySession(cmd.sessionId);
        if (existingGoal?.status === "blocked" && userInput) {
          // 目标处于阻塞状态时，用户发消息协助推进应自动恢复为进行中并把本轮纳入目标上下文。
          goal = services.goalRepo.update(existingGoal.id, { status: "active", waitingReason: null, waitingUntil: null, stopReason: null, bumpEpoch: true });
          services.goalRepo.event(existingGoal.id, cmd.sessionId, "resumed", { source: "user_input" });
          services.publishGoal(goal);
        } else if (existingGoal?.status === "active" && existingGoal.waitingReason && cmd.origin !== "recovery") {
          goal = services.goalRepo.update(existingGoal.id, { waitingReason: null, waitingUntil: null, stopReason: null, bumpEpoch: true });
          services.goalRepo.event(existingGoal.id, cmd.sessionId, "resumed", { source: cmd.notice ? "notice" : "user_input" });
          services.publishGoal(goal);
        } else if (existingGoal?.status === "active" && !existingGoal.waitingReason && cmd.origin !== "recovery") goal = existingGoal;
        if (goal && userInput) services.goalRepo.setOptions(goal.id, { model: cmd.model, permissionMode: cmd.permissionMode, thinking: cmd.thinking, serverIds: cmd.serverIds ?? [] });
      }
      const run = services.runRepo.create(cmd.sessionId, {
        origin: cmd.goal ? (cmd.goalContinuation ? "goal_continuation" : "goal_kickoff") : cmd.origin ?? "manual",
        goalId: goal?.id,
        goalEpoch: goal?.epoch,
      });
      services.runCheckpoints.start(run.id, {
        sessionId: cmd.sessionId, origin: cmd.origin, model: cmd.model, permissionMode: cmd.permissionMode,
        thinking: cmd.thinking, serverIds: cmd.serverIds, goalId: goal?.id, goalEpoch: goal?.epoch,
      });
      services.assistantPartsByRun.set(run.id, []);
      services.liveAssistantByRun.set(run.id, { content: "", parts: [], sequence: 0 });
      const turn = services.turnRepo.create(run.id);
      const prompt = cmd.notice || cmd.goalContinuation ? cmd.message : composerRuntimePrompt(cmd.message).text;
      const mcpCommand = cmd.mcpServerId ? parseMcpCommand(prompt) : undefined;
      const routedMessage = mcpCommand && mcpCommand.serverId === cmd.mcpServerId ? mcpCommand.text : prompt;
      const notificationDelivery = scheduledRun
        ? { ids: [] as string[], prompt: undefined }
        : services.subagentNotificationCoordinator?.pendingPrompt(cmd.sessionId) ?? { ids: [] as string[], prompt: undefined };
      const backgroundDelivery = scheduledRun
        ? { jobIds: [] as string[], prompt: undefined }
        : services.backgroundShell?.pendingPrompt?.(cmd.sessionId) ?? { jobIds: [] as string[], prompt: undefined };
      const modelMessage = [notificationDelivery.prompt, backgroundDelivery.prompt, scheduledRun ? undefined : services.peerSessions?.takeHeld(cmd.sessionId), routedMessage].filter(Boolean).join("\n\n");
      if (cmd.notice) {
        // 定时任务独立执行不重放进会话上下文；其它系统通知保留原生消息供重启续跑。
        services.messageRepo.add(cmd.sessionId, "user", cmd.notice.content, run.id, scheduledRun ? cmd.model : undefined, undefined, undefined, undefined, undefined, undefined,
          scheduledRun ? undefined : { role: "user", content: [{ type: "text", text: modelMessage }], timestamp: Date.now() }, cmd.notice.communication);
        services.sendMessages(cmd.sessionId);
      } else if (!cmd.goalContinuation) {
        // 仅 goal.start 首条消息写入 goalId，避免后续协助消息被前端当作目标起手消息。
        const userMessage = services.messageRepo.add(cmd.sessionId, "user", cmd.message, run.id, undefined, cmd.messageId, cmd.attachments, undefined, cmd.goal ? goal?.id : undefined, cmd.quote);
        services.touchSession(cmd.sessionId, userMessage.createdAt);
      }
      if (cmd.queueItemId) {
        services.queueRepo.remove(cmd.sessionId, cmd.queueItemId);
        services.sendQueue(cmd.sessionId);
      }
      if (cmd.declineSecretId) services.elicitations.declineSecret(cmd.sessionId, cmd.declineSecretId);
      services.emit("agent.started", { runId: run.id, requestId: cmd.requestId, ...(cmd.notice && !cmd.origin ? { followUp: true } : {}) }, cmd.sessionId, run.id);

      Promise.resolve()
        .then(() => {
          if (services.runRepo.get(run.id)?.status === "cancelled") return;
          services.subagentNotificationCoordinator?.markDelivered(notificationDelivery.ids);
          services.backgroundShell?.markDelivered?.(backgroundDelivery.jobIds);
          if (notificationDelivery.ids.length) services.sendSubagentNotifications(cmd.sessionId);
          return services.adapter.run(cmd.sessionId, modelMessage, { model: cmd.model, cwd: workspaceCwd, runId: run.id, eventSessionId: cmd.sessionId, permissionMode: cmd.permissionMode, thinking: cmd.thinking, serverIds: cmd.serverIds, attachments: cmd.attachments, mcpServerId: cmd.mcpServerId, goalId: goal?.id, goalEpoch: goal?.epoch,
            freshContext: scheduledRun, internalTurn: Boolean(cmd.notice || cmd.goalContinuation),
            memoryUserMessage: cmd.notice || cmd.goalContinuation ? undefined : prompt }, (type, payload) =>
          services.emit(type, payload, cmd.sessionId, run.id)
        );
        })
        .then(async () => {
          if (services.runRepo.get(run.id)?.status === "cancelled") return;
          const cancelled = services.cancelledRuns.delete(run.id);
          if (cancelled) {
            await services.subagentController.stopChildren(cmd.sessionId, run.id);
            if (services.runRepo.get(run.id)?.status === "cancelled") return;
          }
          const parts = services.assistantPartsByRun.get(run.id) ?? [];
          const resolvedModel = cmd.model ?? services.runRepo.get(run.id)?.model ?? undefined;
          const assistantMessage = services.persistPartialAssistant(cmd.sessionId, run.id, resolvedModel);
          services.releaseUndeliveredSteers(cmd.sessionId, run.id);
          services.initialUserMessageSeen.delete(run.id);
          services.assistantBuffers.delete(run.id);
          services.assistantStreamBuffers.delete(run.id);
          services.assistantPartsByRun.delete(run.id);
          services.assistantMessageSequenceByRun.delete(run.id);
          services.assistantRawMessagesByRun.delete(run.id);
          services.liveAssistantByRun.delete(run.id);
          for (const key of services.toolCallIds.keys()) if (key.startsWith(`${run.id}:`)) services.toolCallIds.delete(key);
          const status = cancelled ? "cancelled" : "completed";
          services.turnRepo.finish(turn.id, status);
          services.runRepo.finish(run.id, status);
          services.touchSession(cmd.sessionId);
          if (goal) await services.adapter.disposeSession(cmd.sessionId, false);
          await services.releaseBrowserSession(cmd.sessionId);
          services.emit(cancelled ? "agent.cancelled" : "agent.completed", assistantMessage ? {
            message: {
              id: assistantMessage.id,
              role: assistantMessage.role,
              content: assistantMessage.content,
              parts: parts,
              runId: assistantMessage.runId,
              createdAt: assistantMessage.createdAt,
            },
          } : {}, cmd.sessionId, run.id);
          if (!cancelled && !scheduledRun) {
            const current = services.goalRepo.getBySession(cmd.sessionId);
            if (current?.status === "active" && !current.waitingReason) services.scheduleGoalContinuation(cmd.sessionId, current.id, current.epoch);
          }
          services.subagentNotificationCoordinator?.releaseUnconfirmedLive?.(cmd.sessionId);
          services.backgroundShell?.onRunEnded?.(cmd.sessionId, cancelled ? "cancelled" : "completed");
        })
        .catch(async (err) => {
          if (services.runRepo.get(run.id)?.status === "cancelled") return;
          if (notificationDelivery.ids.length) {
            services.subagentNotificationCoordinator?.markPending(notificationDelivery.ids);
            services.sendSubagentNotifications(cmd.sessionId);
          }
          if (backgroundDelivery.jobIds.length) services.backgroundShell?.markPending?.(backgroundDelivery.jobIds);
          const cancelled = services.cancelledRuns.delete(run.id);
          if (cancelled) {
            await services.subagentController.stopChildren(cmd.sessionId, run.id);
            if (services.runRepo.get(run.id)?.status === "cancelled") return;
          }
          const parts = services.assistantPartsByRun.get(run.id) ?? [];
          const resolvedModel = cmd.model ?? services.runRepo.get(run.id)?.model ?? undefined;
          const assistantMessage = services.persistPartialAssistant(cmd.sessionId, run.id, resolvedModel);
          services.releaseUndeliveredSteers(cmd.sessionId, run.id);
          services.initialUserMessageSeen.delete(run.id);
          services.assistantBuffers.delete(run.id);
          services.assistantStreamBuffers.delete(run.id);
          services.assistantPartsByRun.delete(run.id);
          services.assistantMessageSequenceByRun.delete(run.id);
          services.assistantRawMessagesByRun.delete(run.id);
          services.liveAssistantByRun.delete(run.id);
          for (const key of services.toolCallIds.keys()) if (key.startsWith(`${run.id}:`)) services.toolCallIds.delete(key);
          const status = cancelled ? "cancelled" : "failed";
          services.turnRepo.finish(turn.id, status);
          services.runRepo.finish(run.id, status, cancelled ? undefined : String(err));
          services.touchSession(cmd.sessionId);
          if (goal) await services.adapter.disposeSession(cmd.sessionId, false);
          await services.releaseBrowserSession(cmd.sessionId);
          services.emit(cancelled ? "agent.cancelled" : "agent.failed", cancelled
            ? (assistantMessage ? { message: { id: assistantMessage.id, role: assistantMessage.role, content: assistantMessage.content, parts: parts, runId: assistantMessage.runId, createdAt: assistantMessage.createdAt } } : {})
            : runtimeErrorInfo(err), cmd.sessionId, run.id);
          if (goal && !cancelled) settleFailedGoalRun(services, goal, run.id, String(err));
          services.subagentNotificationCoordinator?.releaseUnconfirmedLive?.(cmd.sessionId);
          services.backgroundShell?.onRunEnded?.(cmd.sessionId, cancelled ? "cancelled" : "failed");
        }).catch((error) => {
          services.log.error("run finalization failed", { sessionId: cmd.sessionId, runId: run.id, err: String(error) });
          services.send({ type: "error", requestId: cmd.requestId, ...runtimeErrorInfo(error) });
        });

      services.send({ type: "pong", requestId: cmd.requestId });
      return true;
    }

    case "agent.steer": {
      const delivered = () => services.messageRepo.hasUserMessage(cmd.sessionId, cmd.queueItemId);
      if (delivered() || services.pendingSteers.get(cmd.sessionId)?.some((item) => item.queueItemId === cmd.queueItemId)) {
        services.send({ type: "pong", requestId: cmd.requestId });
        return true;
      }
      const session = services.sessionRepo.get(cmd.sessionId);
      if (!session || !services.adapter.isRunning(cmd.sessionId)) {
        services.send({ type: "error", requestId: cmd.requestId, message: runtimeText("index.the_agent_is_no_longer_running_and_cannot_be") });
        return true;
      }
      const activeRun = services.runRepo.listBySession(cmd.sessionId).find((run) => run.id === cmd.runId && ["created", "running", "waiting_approval", "paused"].includes(run.status));
      if (!activeRun) {
        services.send({ type: "error", requestId: cmd.requestId, message: runtimeText("index.the_target_agent_run_has_ended") });
        return true;
      }
      const pending = { runId: cmd.runId, queueItemId: cmd.queueItemId, message: cmd.message, attachments: cmd.attachments, quote: cmd.quote };
      const steers = services.pendingSteers.get(cmd.sessionId) ?? [];
      steers.push(pending);
      services.pendingSteers.set(cmd.sessionId, steers);
      const confirmsDelivery = services.adapter.confirmsQueuedInput(cmd.runId);
      let accepted = false;
      try {
        accepted = await services.adapter.sendToSession(cmd.sessionId, composerRuntimePrompt(cmd.message).text, "steer", cmd.attachments, cmd.runId);
      } catch (error) {
        services.log.warn("steer rejected", { error: String(error), runId: cmd.runId });
      }
      if (!accepted && !delivered()) {
        const remaining = (services.pendingSteers.get(cmd.sessionId) ?? []).filter((item) => item !== pending);
        if (remaining.length) services.pendingSteers.set(cmd.sessionId, remaining);
        else services.pendingSteers.delete(cmd.sessionId);
        services.send({ type: "error", requestId: cmd.requestId, message: runtimeText("index.pi_is_not_accepting_steering_messages") });
        return true;
      }
      if (accepted && !confirmsDelivery && !delivered()) services.deliverSteer(cmd.sessionId, cmd.runId);
      // Pi consumes this steer only after the waiting tool returns.
      if (cmd.declineSecretId) services.elicitations.declineSecret(cmd.sessionId, cmd.declineSecretId);
      const steeredGoal = services.goalRepo.getBySession(cmd.sessionId);
      if (steeredGoal && (steeredGoal.status === "blocked" || (steeredGoal.status === "active" && steeredGoal.waitingReason))) {
        const timer = services.goalContinuationTimers.get(cmd.sessionId);
        if (timer) { clearTimeout(timer); services.goalContinuationTimers.delete(cmd.sessionId); }
        const sameGoalRun = activeRun.goalId === steeredGoal.id && activeRun.goalEpoch === steeredGoal.epoch;
        const resumed = services.goalRepo.update(steeredGoal.id, {
          status: "active", waitingReason: null, waitingUntil: null, stopReason: null,
          ...(sameGoalRun ? {} : { bumpEpoch: true }),
        });
        services.goalRepo.event(steeredGoal.id, cmd.sessionId, "resumed", { source: "user_steer" });
        services.publishGoal(resumed);
      }
      services.send({ type: "pong", requestId: cmd.requestId });
      return true;
    }

    case "agent.stop": {
      const stoppedRun = services.runRepo.get(cmd.runId);
      // A second press while stopping forces it: the run settles even if a tool ignores the abort.
      const accepted = cmd.force ? services.adapter.forceStop(cmd.runId) : services.adapter.stop(cmd.runId);
      const stale = !accepted && cmd.force && stoppedRun && ["created", "running", "waiting_approval", "paused"].includes(stoppedRun.status);
      if (!accepted && !stale) {
        services.send({ type: "error", requestId: cmd.requestId, message: `unknown active run ${cmd.runId}` });
        return true;
      }
      services.cancelledRuns.add(cmd.runId);
      // Pause goal continuation before awaiting child shutdown: the parent can settle immediately.
      if (stoppedRun) services.titleControllers.get(stoppedRun.sessionId)?.abort();
      if (stoppedRun?.goalId) {
        const goal = services.goalRepo.get(stoppedRun.goalId);
        if (goal?.status === "active") {
          const timer = services.goalContinuationTimers.get(stoppedRun.sessionId);
          if (timer) { clearTimeout(timer); services.goalContinuationTimers.delete(stoppedRun.sessionId); }
          const updated = services.goalRepo.update(goal.id, { status: "paused", waitingReason: null, waitingUntil: null, stopReason: "Paused by user", bumpEpoch: true });
          services.goalRepo.event(goal.id, stoppedRun.sessionId, "paused", { reason: "Paused by user" }, cmd.runId);
          services.publishGoal(updated);
        }
      }
      if (stoppedRun) await services.subagentController.stopChildren(stoppedRun.sessionId, cmd.runId, cmd.force);
      if (stale && stoppedRun && services.runRepo.get(cmd.runId)?.status !== "cancelled") {
        const parts = services.assistantPartsByRun.get(cmd.runId) ?? [];
        const message = services.persistPartialAssistant(stoppedRun.sessionId, cmd.runId);
        services.releaseUndeliveredSteers(stoppedRun.sessionId, cmd.runId);
        for (const map of [services.assistantBuffers, services.assistantStreamBuffers, services.assistantPartsByRun, services.assistantMessageSequenceByRun, services.assistantRawMessagesByRun, services.liveAssistantByRun]) map.delete(cmd.runId);
        services.initialUserMessageSeen.delete(cmd.runId);
        for (const key of services.toolCallIds.keys()) if (key.startsWith(`${cmd.runId}:`)) services.toolCallIds.delete(key);
        for (const turn of services.turnRepo.listByRun(cmd.runId)) if (turn.status === "running") services.turnRepo.finish(turn.id, "cancelled");
        for (const [id, runId] of services.approvalRuns) if (runId === cmd.runId) {
          services.adapter.reject(id);
          services.commandApprovals.reject(id);
          services.approvalRuns.delete(id);
          services.approvalToolCalls.delete(id);
        }
        services.cancelledRuns.delete(cmd.runId);
        services.runRepo.finish(cmd.runId, "cancelled");
        services.emit("agent.cancelled", message ? { message: { ...message, parts } } : {}, stoppedRun.sessionId, cmd.runId);
        services.subagentNotificationCoordinator?.releaseUnconfirmedLive?.(stoppedRun.sessionId);
        services.backgroundShell?.onRunEnded?.(stoppedRun.sessionId, "cancelled");
      }
      services.send({ type: "pong", requestId: cmd.requestId });
      return true;
    }

    case "tool.approve":
      services.adapter.approve(cmd.approvalId);
      services.commandApprovals.approve(cmd.approvalId);
      if (services.approvalRuns.has(cmd.approvalId)) {
        const runId = services.approvalRuns.get(cmd.approvalId)!;
        services.runRepo.setStatus(runId, "running");
        const toolCallId = services.approvalToolCalls.get(cmd.approvalId);
        if (toolCallId) services.toolCallRepo.setStatus(toolCallId, "running");
        const run = services.runRepo.get(runId);
        if (run) services.emit("run.status", { status: "running" }, run.sessionId, runId);
      }
      services.approvalRuns.delete(cmd.approvalId);
      services.approvalToolCalls.delete(cmd.approvalId);
      services.send({ type: "pong", requestId: cmd.requestId });
      return true;

    case "tool.reject":
      services.adapter.reject(cmd.approvalId);
      services.commandApprovals.reject(cmd.approvalId);
      if (services.approvalRuns.has(cmd.approvalId)) {
        const runId = services.approvalRuns.get(cmd.approvalId)!;
        services.runRepo.setStatus(runId, "running");
        const toolCallId = services.approvalToolCalls.get(cmd.approvalId);
        if (toolCallId) services.toolCallRepo.setStatus(toolCallId, "running");
        const run = services.runRepo.get(runId);
        if (run) services.emit("run.status", { status: "running" }, run.sessionId, runId);
      }
      services.approvalRuns.delete(cmd.approvalId);
      services.approvalToolCalls.delete(cmd.approvalId);
      services.send({ type: "pong", requestId: cmd.requestId });
      return true;
    default: return false;
  }
}
