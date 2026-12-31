import { runtimeError, runtimeErrorInfo, runtimeText } from "./runtime-localization";
import { composerRuntimePrompt, type RuntimeCommand, type RuntimeEvent, type SessionInfo, type WorkspaceInfo } from "@qone/protocol";
import path from "node:path";
import { homedir } from "node:os";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { qoneChatsDir } from "@qone/shared";
import { listWorkspaceFiles, readWorkspaceFile, workspaceGit, workspaceDiff } from "./workspace.js";
import { readFilePreview } from "./file-preview.js";
import { historyRelated } from "./session-history-related.js";
import { subagentInfo } from "./subagent-runner.js";
import { generatedSessionTitle, provisionalSessionTitle } from "./session-title.js";
import { artifactInfo } from "./file-delivery.js";
import { sessionBusyError, sessionHasActiveRun, truncateSessionFromMessage } from "./runtime-commands.js";
import type { runtimeCommandServices } from "./index.js";
import { goalContinuationPrompt } from "./goal-policy.js";
import { removeStorageArea, storageState } from "./storage-overview.js";

// The built-in chats workspace is named in the requesting client's language.
const workspaceInfo = (workspace: WorkspaceInfo): WorkspaceInfo =>
  workspace.path === qoneChatsDir() ? { ...workspace, kind: "chats", name: runtimeText("workspace.chats") } : workspace;

export async function handleSessionCommand(cmd: RuntimeCommand, services: ReturnType<typeof runtimeCommandServices>): Promise<boolean> {
  switch (cmd.type) {
    case "session.snapshot": {
      const events: RuntimeEvent[] = [];
      const snapshotServices = { ...services, send: (event: RuntimeEvent) => { events.push(event); } };
      const sessionRuns = services.sendMessages(cmd.sessionId, cmd.requestId, snapshotServices.send, cmd);
      await handleSessionCommand({ type: "goal.get", requestId: cmd.requestId, sessionId: cmd.sessionId }, snapshotServices);
      services.sendQueue(cmd.sessionId, snapshotServices.send);
      if (!cmd.pageSize) {
        // Legacy snapshots use separate events; paged clients receive them with the message window.
        const related = historyRelated(services, cmd.sessionId, sessionRuns);
        events.push({ type: "session.toolCalls", sessionId: cmd.sessionId, toolCalls: related.toolCalls },
          { type: "session.runs", sessionId: cmd.sessionId, runs: related.runs },
          { type: "session.subagents", sessionId: cmd.sessionId, subagents: related.subagents });
      }
      services.sendSubagentNotifications(cmd.sessionId, snapshotServices.send);
      events.push({ type: "artifact.list", sessionId: cmd.sessionId, artifacts: services.artifactRepo.listBySession(cmd.sessionId).map(artifactInfo) });
      events.push({ type: "background-shell.jobs", sessionId: cmd.sessionId, jobs: services.backgroundShell.list(cmd.sessionId) });
      services.sendBatch(events);
      return true;
    }
    case "ping":
      services.send({
        type: "pong",
        requestId: cmd.requestId,
        compaction: services.adapter.getCompactionPreferences(),
        toolPaths: { home: homedir(), root: path.resolve(path.sep) },
        capabilities: [
          "model.resolve-metadata",
          "model.metadata-sources",
          "workspace.explorer.v2",
          "workspace.files",
          "workspace.git",
          "workspace.gitDiff",
          "file.read",
          "file.preview",
          "browser.connect",
          "reach.channels",
          "reach.podcast.configure",
          "subagents.v1",
          "subagent.notifications",
          "session.snapshot", "session.pages",
          "session.truncate",
        ],
      });
      // A reloaded window gets the questions MCP servers are still waiting on.
      services.elicitations.publish();
      return true;

    case "session.create": {
      if (!services.workspaceRepo.get(cmd.workspaceId)) {
        services.send({ type: "error", requestId: cmd.requestId, message: `unknown workspace ${cmd.workspaceId}` });
        return true;
      }
      if (cmd.resumeFrom && !services.memory.continuation(cmd.workspaceId, cmd.resumeFrom)) {
        services.send({ type: "error", requestId: cmd.requestId, ...runtimeErrorInfo(runtimeError("memory.resume_unavailable")) });
        return true;
      }
      const s = services.sessionRepo.create(cmd.title, cmd.workspaceId);
      if (cmd.resumeFrom) services.settingsRepo.set(`memory.resume:${s.id}`, cmd.resumeFrom);
      const info = services.toInfo(s);
      services.projectResources.session(info);
      services.send({ type: "session.created", session: info });
      return true;
    }

    case "session.side-chat.create": {
      try {
        const session = services.sideConversations.create(cmd);
        services.projectResources.session(session);
        services.send({ type: "session.side-chat.created", requestId: cmd.requestId, sessionId: cmd.sessionId, queueItemId: cmd.queueItemId, session: session });
        if (cmd.queueItemId) services.sendQueue(cmd.sessionId);
        services.sendMessages(session.id);
        services.sendQueue(session.id);
      } catch (error) {
        services.send({ type: "error", requestId: cmd.requestId, ...runtimeErrorInfo(error) });
      }
      return true;
    }

    case "session.generate-title": {
      await services.ensureModelsReady();
      const provisional = provisionalSessionTitle(cmd.prompt);
      const current = services.sessionRepo.get(cmd.sessionId);
      if (!current) {
        services.send({ type: "error", requestId: cmd.requestId, message: `unknown session ${cmd.sessionId}` });
        return true;
      }
      if (current.title !== "New session") {
        services.send({ type: "session.renamed", session: services.toInfo(current) });
        return true;
      }
      const provisionalInfo = services.toInfo(services.sessionRepo.rename(cmd.sessionId, provisional));
      services.projectResources.session(provisionalInfo);
      services.send({ type: "session.renamed", session: provisionalInfo });
      services.titleControllers.get(cmd.sessionId)?.abort();
      const controller = new AbortController();
      services.titleControllers.set(cmd.sessionId, controller);
      const selection = services.memory.modelSelection;
      const model = selection.modelId ?? cmd.model;
      try {
        const raw = await services.adapter.generateTitle(cmd.prompt, cmd.model, controller.signal, selection);
        const title = generatedSessionTitle(raw);
        if (!title) {
          if (!controller.signal.aborted) {
            services.log.warn("title generation returned unusable title", { sessionId: cmd.sessionId, model });
          }
        } else if (!controller.signal.aborted && services.sessionRepo.get(cmd.sessionId)?.title === provisional && title !== provisional) {
          const finalInfo = services.toInfo(services.sessionRepo.rename(cmd.sessionId, title));
          services.projectResources.session(finalInfo);
          services.send({ type: "session.renamed", session: finalInfo });
        }
      } catch (error) {
        if (!controller.signal.aborted) services.log.warn("title generation failed", { sessionId: cmd.sessionId, model, error: String(error) });
      } finally {
        if (services.titleControllers.get(cmd.sessionId) === controller) services.titleControllers.delete(cmd.sessionId);
      }
      return true;
    }

    case "session.list": {
      if (cmd.pageSize) {
        const rows = services.sessionRepo.listPage(cmd.pageSize + 1, cmd.before);
        const more = rows.length > cmd.pageSize;
        if (more) rows.pop();
        const last = rows.at(-1);
        const next = more && last ? { rowid: last.rowid, updatedAt: last.session.updatedAt } : undefined;
        const infos = rows.map(row => services.toInfo(row.session));
        services.send({ type: "session.list", sessions: infos.filter(info => !info.sideChat),
          sideChats: infos.filter(info => info.sideChat), page: { requestId: cmd.requestId, next } });
        return true;
      }
      const workspaceIds = services.workspaceRepo.ids();
      const sessions: SessionInfo[] = [];
      const sideChats: SessionInfo[] = [];
      for (const row of services.sessionRepo.list()) {
        if (!row.workspaceId || !workspaceIds.has(row.workspaceId)) continue;
        const session = services.toInfo(row);
        (session.sideChat ? sideChats : sessions).push(session);
      }
      services.send({ type: "session.list", sessions, sideChats });
      return true;
    }

    case "session.search":
      services.send({ type: "session.search", requestId: cmd.requestId, query: cmd.query, results: services.searchSessions(cmd.query) });
      return true;

    case "session.rename": {
      services.titleControllers.get(cmd.sessionId)?.abort();
      try {
        const renamed = services.toInfo(services.sessionRepo.rename(cmd.sessionId, cmd.title));
        services.projectResources.session(renamed);
        services.send({ type: "session.renamed", session: renamed });
      } catch (error) {
        services.send({ type: "error", requestId: cmd.requestId, ...runtimeErrorInfo(error) });
      }
      return true;
    }

    case "session.delete": {
      services.titleControllers.get(cmd.sessionId)?.abort();
      const active = services.runRepo.listBySession(cmd.sessionId).filter((run) => ["created", "running", "waiting_approval", "paused"].includes(run.status));
      for (const run of active) { services.adapter.stop(run.id); services.cancelledRuns.add(run.id); }
      const stopped = await Promise.all(active.map((run) => services.adapter.waitForRun(run.id)));
      if (stopped.some((done) => !done)) {
        services.send({ type: "error", requestId: cmd.requestId, message: "conversation is still stopping" });
        return true;
      }
      for (const sessionId of services.sideConversations.childrenOf(cmd.sessionId)) {
        await services.handle({ type: "session.delete", requestId: crypto.randomUUID(), sessionId });
      }
      await services.subagentController.dispose(cmd.sessionId);
      services.backgroundShell.disposeSession(cmd.sessionId);
      services.subagentNotificationCoordinator?.dispose(cmd.sessionId);
      for (const child of services.subagentRunRepo.listBySession(cmd.sessionId)) {
        if (child.executionSessionId) services.subagentNotificationCoordinator?.dispose(child.executionSessionId);
        services.subagentPublisher.forget(child.runId);
      }
      await services.adapter.disposeSession(cmd.sessionId);
      const deletedGoalTimer = services.goalContinuationTimers.get(cmd.sessionId);
      if (deletedGoalTimer) { clearTimeout(deletedGoalTimer); services.goalContinuationTimers.delete(cmd.sessionId); }
      const generatedFiles = services.artifactRepo.listBySession(cmd.sessionId);
      const deletedSession = services.sessionRepo.get(cmd.sessionId);
      services.sessionRepo.delete(cmd.sessionId);
      services.settingsRepo.set(`queue:${cmd.sessionId}`, []);
      services.settingsRepo.set(`side-chat:${cmd.sessionId}`, null);
      services.send({ type: "session.deleted", sessionId: cmd.sessionId });
      void services.memory.refresh();
      await services.generatedArtifacts.removeFiles(generatedFiles);
      if (deletedSession) {
        await services.projectResources.removeSession(deletedSession.workspaceId, cmd.sessionId).catch((error) =>
          services.log.warn("failed to remove deleted session resources", { sessionId: cmd.sessionId, error: String(error) }));
      }
      services.send({ type: "pong", requestId: cmd.requestId });
      return true;
    }

    case "session.truncate": {
      if (sessionHasActiveRun(services, cmd.sessionId)) {
        services.send(sessionBusyError(cmd.requestId));
        return true;
      }
      services.startingRunSessions.add(cmd.sessionId);
      try {
        const { index, removed, kept } = await truncateSessionFromMessage(services, cmd.sessionId, cmd.messageId);
        if (index === 0) services.titleControllers.get(cmd.sessionId)?.abort();
        const goal = services.goalRepo.getBySession(cmd.sessionId);
        const clearedGoal = goal && removed.some((message) => message.goalId === goal.id)
          && !kept.some((message) => message.goalId === goal.id)
          ? goal : undefined;
        if (clearedGoal) {
          const timer = services.goalContinuationTimers.get(cmd.sessionId);
          if (timer) { clearTimeout(timer); services.goalContinuationTimers.delete(cmd.sessionId); }
          services.goalRepo.deleteForSession(cmd.sessionId);
        }
        const events: RuntimeEvent[] = [];
        const batchServices = { ...services, send: (event: RuntimeEvent) => { events.push(event); } };
        services.sendMessages(cmd.sessionId, undefined, batchServices.send, { reset: true });
        if (clearedGoal) events.push({ type: "goal.cleared", sessionId: cmd.sessionId, goalId: clearedGoal.id });
        const refreshes: RuntimeCommand[] = [];
        if (!services.historyPageSize) refreshes.push(
          { type: "session.runs", requestId: cmd.requestId, sessionId: cmd.sessionId },
          { type: "session.toolCalls", requestId: cmd.requestId, sessionId: cmd.sessionId },
          { type: "session.subagents", requestId: cmd.requestId, sessionId: cmd.sessionId },
        );
        refreshes.push(
          { type: "session.subagentNotifications", requestId: cmd.requestId, sessionId: cmd.sessionId },
          { type: "artifact.list", requestId: cmd.requestId, sessionId: cmd.sessionId },
        );
        await Promise.all(refreshes.map((request) => handleSessionCommand(request, batchServices)));
        events.push({ type: "pong", requestId: cmd.requestId });
        services.sendBatch(events);
      } catch (error) {
        services.send({ type: "error", requestId: cmd.requestId, ...runtimeErrorInfo(error) });
      } finally {
        services.startingRunSessions.delete(cmd.sessionId);
      }
      return true;
    }

    case "session.messages":
      services.sendMessages(cmd.sessionId, cmd.requestId, services.send, cmd);
      return true;

    case "goal.get": {
      const goal = services.goalRepo.getBySession(cmd.sessionId);
      services.send({ type: "goal.current", sessionId: cmd.sessionId, ...(goal ? { goal: goal } : {}) });
      if (goal?.status === "active") {
        if (goal.waitingUntil && goal.waitingReason) services.scheduleGoalWakeup(cmd.sessionId, goal.id, goal.waitingReason, goal.waitingUntil);
        // 只要会话存在任意活跃运行（含普通消息、后台唤醒、压缩等），不得再次触发 Goal 自动续跑。
        else if (!goal.waitingReason && !sessionHasActiveRun(services, cmd.sessionId)) {
          services.scheduleGoalContinuation(cmd.sessionId, goal.id, goal.epoch);
        }
      }
      return true;
    }

    case "goal.start": {
      const session = services.sessionRepo.get(cmd.sessionId);
      if (!session || !session.workspaceId) {
        services.send({ type: "error", requestId: cmd.requestId, message: "select a workspace before starting a goal" });
        return true;
      }
      const objective = composerRuntimePrompt(cmd.objective).text;
      if (!objective.trim()) {
        services.send({ type: "error", requestId: cmd.requestId, message: "goal objective cannot be empty" });
        return true;
      }
      const previous = services.goalRepo.getBySession(cmd.sessionId);
      if (cmd.replaceFromMessageId && !services.messageRepo.hasUserMessage(cmd.sessionId, cmd.replaceFromMessageId)) {
        services.send({ type: "error", requestId: cmd.requestId, message: "user message not found in session" });
        return true;
      }
      const activeRun = services.runRepo.listBySession(cmd.sessionId).find((run) =>
        !services.subagentRunRepo.get(run.id) && ["created", "running", "waiting_approval", "paused"].includes(run.status));
      if (services.startingRunSessions.has(cmd.sessionId) ||
          (activeRun && activeRun.goalId !== previous?.id) ||
          (services.adapter.isRunning(cmd.sessionId) && activeRun?.goalId !== previous?.id)) {
        services.send(sessionBusyError(cmd.requestId));
        return true;
      }
      if (previous && ["active", "paused", "blocked"].includes(previous.status)) {
        const active = services.runRepo.listBySession(cmd.sessionId).find((run) => run.goalId === previous.id && ["created", "running", "waiting_approval", "paused"].includes(run.status));
        if (active) { services.adapter.stop(active.id); services.cancelledRuns.add(active.id); await services.adapter.waitForRun(active.id); }
        const timer = services.goalContinuationTimers.get(cmd.sessionId);
        if (timer) { clearTimeout(timer); services.goalContinuationTimers.delete(cmd.sessionId); }
      }
      if (previous) {
        services.goalRepo.deleteForSession(cmd.sessionId);
      }
      // 仅重建 Pi 会话以注入 Goal 工具，保留 Antigravity ACP 会话记录、提示缓存与上下文用量。
      await services.adapter.disposeSession(cmd.sessionId, false);
      const goal = services.goalRepo.create(cmd.sessionId, objective, { model: cmd.model, permissionMode: cmd.permissionMode, thinking: cmd.thinking, serverIds: cmd.serverIds });
      services.publishGoal(goal);
      await services.handle({ type: "agent.run", requestId: cmd.requestId, sessionId: cmd.sessionId, message: cmd.objective, queueItemId: cmd.queueItemId, goal: true, attachments: cmd.attachments, quote: cmd.quote, messageId: cmd.messageId, replaceFromMessageId: cmd.replaceFromMessageId, model: cmd.model, permissionMode: cmd.permissionMode, thinking: cmd.thinking, serverIds: cmd.serverIds });
      return true;
    }

    case "goal.pause": {
      const goal = services.goalRepo.getBySession(cmd.sessionId);
      if (!goal) throw new Error("no goal in this session");
      if (goal.status !== "active") throw new Error("only an active goal can be paused");
      // 暂停目标只停止后续自动续跑并更新目标状态，不中断当前正在执行的会话轮次。
      const timer = services.goalContinuationTimers.get(cmd.sessionId);
      if (timer) { clearTimeout(timer); services.goalContinuationTimers.delete(cmd.sessionId); }
      const updated = services.goalRepo.update(goal.id, { status: "paused", waitingReason: null, waitingUntil: null, stopReason: cmd.reason ?? "Paused by user", bumpEpoch: true });
      services.goalRepo.event(goal.id, cmd.sessionId, "paused", { reason: cmd.reason ?? "Paused by user" });
      services.publishGoal(updated);
      return true;
    }

    case "goal.resume": {
      const goal = services.goalRepo.getBySession(cmd.sessionId);
      if (!goal) throw new Error("no goal in this session");
      if (goal.status === "complete") throw new Error("completed goal cannot be resumed");
      if (goal.status === "active" && !goal.waitingReason) throw new Error("goal is already active");
      const resumeTimer = services.goalContinuationTimers.get(cmd.sessionId);
      if (resumeTimer) { clearTimeout(resumeTimer); services.goalContinuationTimers.delete(cmd.sessionId); }
      const updated = services.goalRepo.update(goal.id, { status: "active", waitingReason: null, waitingUntil: null, stopReason: null, bumpEpoch: true });
      services.goalRepo.event(goal.id, cmd.sessionId, "resumed", {});
      if (cmd.model) services.goalRepo.setOptions(goal.id, { model: cmd.model, permissionMode: cmd.permissionMode, thinking: cmd.thinking, serverIds: cmd.serverIds ?? [] });
      services.publishGoal(updated);
      if (sessionHasActiveRun(services, cmd.sessionId)) {
        services.send({ type: "pong", requestId: cmd.requestId });
        return true;
      }
      const options = services.goalRepo.getOptions(goal.id);
      await services.handle({ type: "agent.run", requestId: cmd.requestId, sessionId: cmd.sessionId, message: goalContinuationPrompt(updated.objective), goal: true, goalContinuation: true, ...options });
      return true;
    }

    case "goal.clear": {
      const goal = services.goalRepo.getBySession(cmd.sessionId);
      if (goal) {
        // Clearing only ends goal scheduling; the current turn finishes as a normal turn without continuation.
        const timer = services.goalContinuationTimers.get(cmd.sessionId);
        if (timer) { clearTimeout(timer); services.goalContinuationTimers.delete(cmd.sessionId); }
        services.goalRepo.deleteForSession(cmd.sessionId);
        services.send({ type: "goal.cleared", sessionId: cmd.sessionId, goalId: goal.id });
      }
      return true;
    }

    case "session.queue.list":
      services.sendQueue(cmd.sessionId, services.send);
      return true;

    case "queue.upsert":
      if (cmd.item.sessionId !== cmd.sessionId) {
        services.send({ type: "error", requestId: cmd.requestId, message: "queue item session mismatch" });
        return true;
      }
      services.queueRepo.upsert(cmd.item);
      services.sendQueue(cmd.sessionId);
      return true;

    case "queue.edit":
      if (cmd.item.sessionId !== cmd.sessionId) {
        services.send({ type: "error", requestId: cmd.requestId, message: "queue item session mismatch" });
        return true;
      }
      services.queueRepo.upsert(cmd.item);
      services.sendQueue(cmd.sessionId);
      return true;

    case "queue.sync":
      if (cmd.items.some((item) => item.sessionId !== cmd.sessionId)) {
        services.send({ type: "error", requestId: cmd.requestId, message: "queue item session mismatch" });
        return true;
      }
      services.queueRepo.replace(cmd.sessionId, cmd.items);
      services.sendQueue(cmd.sessionId);
      return true;

    case "queue.remove":
      services.queueRepo.remove(cmd.sessionId, cmd.queueItemId);
      services.sendQueue(cmd.sessionId);
      return true;

    case "session.runs": {
      const subagentIds = new Set(services.subagentRunRepo.listBySession(cmd.sessionId).map((row) => row.runId));
      services.send({
        type: "session.runs",
        sessionId: cmd.sessionId,
        runs: services.runRepo.listBySession(cmd.sessionId).filter((run) => !subagentIds.has(run.id)).map((r) => ({
          id: r.id,
          sessionId: r.sessionId,
          status: r.status as never,
          startedAt: r.startedAt ?? undefined,
          completedAt: r.completedAt ?? undefined,
          error: r.error ?? undefined,
        })),
      });
      return true;
    }

    case "session.toolCalls": {
      const subagentIds = new Set(services.subagentRunRepo.listBySession(cmd.sessionId).map((row) => row.runId));
      services.send({ type: "session.toolCalls", sessionId: cmd.sessionId, toolCalls: services.toolCallRepo.listBySession(cmd.sessionId).filter((call) => !subagentIds.has(call.runId) || call.toolName.startsWith("server_")).map((t) => ({
        parentToolCallId: t.parentToolCallId ?? undefined,
        serverOperation: t.serverOperation ? JSON.parse(t.serverOperation) : undefined,
        sourceSubagentId: subagentIds.has(t.runId) ? t.runId : undefined,
        id: t.id, runId: t.runId, toolName: t.toolName,
        arguments: t.arguments ?? undefined, resultSummary: t.resultSummary ?? undefined,
        status: t.status, startedAt: t.startedAt ?? undefined, completedAt: t.completedAt ?? undefined,
        durationMs: t.durationMs ?? undefined,
      })) });
      return true;
    }

    case "session.subagents":
      services.send({ type: "session.subagents", sessionId: cmd.sessionId, subagents: services.subagentRunRepo.listBySession(cmd.sessionId).flatMap((row) => {
        const info = subagentInfo(row.runId, services.subagentRunRepo, services.runRepo, services.subagentStreams, services.assistantPartsByRun.get(row.runId));
        return info ? [services.subagentPublisher.snapshot(info)] : [];
      }) });
      return true;

    case "session.subagentNotifications":
      services.sendSubagentNotifications(cmd.sessionId, services.send);
      return true;

    case "artifact.list":
      services.send({ type: "artifact.list", sessionId: cmd.sessionId, artifacts: services.artifactRepo.listBySession(cmd.sessionId).map(artifactInfo) });
      return true;

    case "artifact.delete":
      try {
        await services.fileDelivery.delete(cmd.sessionId, cmd.artifactId, cmd.requestId);
      } catch (error) {
        services.send({ type: "error", requestId: cmd.requestId, ...runtimeErrorInfo(error) });
      }
      return true;

    case "storage.get":
    case "storage.remove":
      try {
        if (cmd.type === "storage.remove") await removeStorageArea(services.db, cmd.area);
        services.send({ type: "storage.state", requestId: cmd.requestId, ...await storageState(services.db) });
      } catch (error) {
        services.send({ type: "error", requestId: cmd.requestId, ...runtimeErrorInfo(error) });
      }
      return true;

    case "workspace.list": {
      // Chats without an imported project run in a built-in workspace that is created on demand.
      const chatsPath = qoneChatsDir();
      let workspaces = services.workspaceRepo.list();
      if (!workspaces.some((workspace) => workspace.path === chatsPath)) {
        mkdirSync(chatsPath, { recursive: true });
        services.projectResources.project(services.workspaceRepo.upsert("Chats", chatsPath));
        workspaces = services.workspaceRepo.list();
      }
      services.send({ type: "workspace.list", workspaces: workspaces.map(workspaceInfo) });
      return true;
    }

    case "workspace.upsert": {
      const workspacePath = path.resolve(cmd.path);
      if (!existsSync(workspacePath) || !statSync(workspacePath).isDirectory()) {
        services.send({ type: "error", requestId: cmd.requestId, message: `workspace directory does not exist: ${cmd.path}` });
        return true;
      }
      const workspace = workspaceInfo(services.workspaceRepo.upsert(cmd.name, workspacePath));
      services.projectResources.project(workspace);
      services.send({ type: "workspace.updated", workspace });
      return true;
    }

    case "workspace.rename": {
      try {
        const workspace = workspaceInfo(services.workspaceRepo.rename(cmd.workspaceId, cmd.name));
        services.projectResources.project(workspace);
        services.send({ type: "workspace.renamed", workspace });
      } catch (error) {
        services.send({ type: "error", requestId: cmd.requestId, ...runtimeErrorInfo(error) });
      }
      return true;
    }

    case "workspace.delete":
      if (!services.workspaceRepo.get(cmd.workspaceId)) {
        services.send({ type: "error", requestId: cmd.requestId, message: `unknown workspace ${cmd.workspaceId}` });
        return true;
      }
      services.workspaceRepo.delete(cmd.workspaceId);
      services.projectResources.removeProjectMetadata(cmd.workspaceId);
      services.send({ type: "workspace.deleted", workspaceId: cmd.workspaceId });
      return true;

    case "file.preview": {
      const workspace = cmd.workspaceId ? services.workspaceRepo.get(cmd.workspaceId) : undefined;
      if (cmd.workspaceId && !workspace) throw new Error("Unknown workspace");
      services.send({ type: cmd.type, requestId: cmd.requestId, workspaceId: cmd.workspaceId, path: cmd.path, file: await readFilePreview(cmd.path, workspace?.path, cmd.full, cmd.ifVersion) });
      return true;
    }
    case "workspace.files":
    case "workspace.git":
    case "workspace.gitDiff":
    case "file.read": {
      const workspace = services.workspaceRepo.get(cmd.workspaceId);
      if (!workspace) throw new Error("Unknown workspace");
      const context = { requestId: cmd.requestId, workspaceId: workspace.id };
      if (cmd.type === "workspace.files") {
        services.send({ type: cmd.type, ...context, path: cmd.path ?? "", files: await listWorkspaceFiles(workspace.path, cmd.path) });
      } else if (cmd.type === "workspace.git") {
        services.send({ type: cmd.type, ...context, ...await workspaceGit(workspace.path) });
      } else if (cmd.type === "workspace.gitDiff") {
        services.send({ type: cmd.type, ...context, path: cmd.path, ...await workspaceDiff(workspace.path, cmd.path, cmd.scope) });
      } else {
        services.send({ type: cmd.type, ...context, path: cmd.path, ...await readWorkspaceFile(workspace.path, cmd.path) });
      }
      return true;
    }
    default: return false;
  }
}
