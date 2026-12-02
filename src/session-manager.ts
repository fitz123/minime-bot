import {
  EFFORT_CURRENT_CONVERSATION, EFFORT_DEFAULT_PERMISSION, EFFORT_USAGE, EffortConfirmationTimeout, EffortControlError,
  effortInvocation, formatEffortError, formatEffortStatus, parseEffortAction, parseEffortNotice,
  SESSION_EFFORT_COMMAND, SESSION_EFFORT_ACK_COMMAND, type EffortRequestAction, type EffortResult,
} from "./session-effort-wire.js";
import { RICH_RESERVED_DIR } from "./telegram-rich.js";
import { type ChildProcess } from "node:child_process";
import { chmodSync, createWriteStream, existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync, type Stats, unlinkSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { on } from "node:events";
import PQueue from "p-queue";
import { resolveBinding } from "./telegram-binding.js";
import type { TelegramBindingReload } from "./telegram-binding-reload.js";
import { CollaborationDeliveryError, collaborationPrompt, collaborationTransport, type Delivery, type Endpoint } from "./collaboration.js";
import type { Address } from "./collaboration.js";
import { topicScopeEnabled, type PrivateTopicController, type TopicApply } from "./private-topics.js";
import type { TopicRecord, TopicTarget } from "./topic-store.js";
import type { BoundSessionState, PendingSessionRecoveryNotice, PlatformContext, SessionRecoveryReason, SessionState, StreamLine, BotConfig, AgentConfig, NativeEffortLevel, TelegramBinding } from "./types.js";
import { spawnPiRpcSession, sendPiPrompt, sendPiSteer, sendPiAcknowledgedSteer, sendPiGetState, readPiStream, parsePiStartupIdentityRecord, assertPiSessionIdentityMatchesBinding, PiStartupBlockingUiError, NewlineOnlyJsonlSplitter, handlePiExtensionUiRecord, normalizePiModel, PI_EXTENSIONS_DISABLED_ENV, PI_PROVIDER, type PiAcknowledgedSteerResult, type PiRpcEvent, type PiSpawnExtensionOptions, type PiSpawnRuntimeEnvOptions, type PiStartupDiagnostics } from "./pi-rpc-protocol.js";
import { SessionStore } from "./session-store.js";
import { AgentRuntimeClient } from "./agent-runtime-client.js";
import { AgentRuntimeError, AgentRuntimeUncertainError, workerChatLaneId, workerRouteDigest, type AgentLaneState } from "./agent-runtime-protocol.js";
import { log } from "./logger.js";
import { recordResultMetrics, recordPiRetry, recordPiTurnDuration, sessionsActive, sessionCrashes, piSessionResumeDiscarded } from "./metrics.js";
import { ensureSessionMediaDir, cleanupSessionMediaDir, cleanupStaleSessionMedia } from "./media-store.js";
import { resolveWorkspaceContract } from "./workspace-contract.js";
import {
  inspectInteractiveSessionBinding,
  resolveInteractiveSessionLocation,
  type InteractiveSessionBinding,
  type InteractiveTranscriptFailure,
} from "./interactive-session-binding.js";
import {
  assertInteractiveSessionBindingOpenable,
  preseedInteractiveSessionBinding,
} from "./interactive-session-seed.js";

const LOG_DIR = process.env.LOG_DIR ?? join(homedir(), ".minime", "logs");
const OUTBOX_DIR_NAME = "bot-outbox";
const STARTUP_TIMEOUT_MS = 10_000;
const WORKER_ROUTE_CHANGED = "Worker routing changed. Restart the controller before sending more messages to this lane.";
const SESSION_SLOTS_BUSY = "all bot session slots are busy";
const PI_EXACT_OPEN_REJECTION_SETTLE_MS = 300;
const RESPONSE_ACTIVITY_TIMEOUT_MS = 1_800_000; // 30 minutes with no events = hung
const RESPONSE_LIVENESS_PROBE_TIMEOUT_MS = 10_000;
const CRASH_BACKOFF_BASE_MS = 5_000; // Base delay for crash backoff
const MAX_CRASH_BACKOFF_MS = 60_000; // Maximum backoff delay (1 minute)
export const MAX_CRASH_RESTARTS = 5; // Block session after this many consecutive crashes
export const WORKER_MEDIA_UNSUPPORTED = "Attachments and voice messages are unavailable for worker-routed agents.";

class HumanInputPendingError extends Error {}

class SessionStartupSupersededError extends Error {
  constructor() {
    super("Session startup superseded by clean");
    this.name = "SessionStartupSupersededError";
  }
}

/** Deterministic outbox directory path for a given chat. */
export function outboxDir(chatId: string): string {
  const safeChatId = chatId.replace(/[^a-zA-Z0-9_-]/g, "_");
  return join(resolveWorkspaceContract().paths.runtimeDir, OUTBOX_DIR_NAME, safeChatId);
}

function isMissingErr(err: unknown): boolean {
  return (err as NodeJS.ErrnoException).code === "ENOENT";
}

function assertOwnedByCurrentUser(path: string, stat: Stats): void {
  const getuid = process.getuid;
  if (typeof getuid === "function" && stat.uid !== getuid.call(process)) {
    throw new Error(`Refusing to use ${path}: owned by uid ${stat.uid}`);
  }
}

function verifyPrivateDir(path: string): void {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) {
    throw new Error(`Refusing to use ${path}: it is a symlink`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`Refusing to use ${path}: not a directory`);
  }
  assertOwnedByCurrentUser(path, stat);
  if ((stat.mode & 0o777) !== 0o700) {
    chmodSync(path, 0o700);
  }
}

function ensurePrivateDir(path: string): void {
  try {
    verifyPrivateDir(path);
    return;
  } catch (err) {
    if (!isMissingErr(err)) {
      throw err;
    }
  }
  mkdirSync(path, { recursive: true, mode: 0o700 });
  verifyPrivateDir(path);
}

export function removeOutboxDirIfPresent(path: string, preserveReservations = false): void {
  if (!existsSync(path)) return;
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) {
      unlinkSync(path);
      return;
    }
  } catch (err) {
    if (isMissingErr(err)) return;
    throw err;
  }
  if (preserveReservations && existsSync(join(path, RICH_RESERVED_DIR))) {
    for (const name of readdirSync(path)) {
      if (name !== RICH_RESERVED_DIR) rmSync(join(path, name), { recursive: true, force: true });
    }
    log.warn("session-manager", `Retained inline photo reservations under outbox/${RICH_RESERVED_DIR}; no automatic replay`);
    return;
  }
  rmSync(path, { recursive: true, force: true });
}

function prepareOutboxDir(outboxPath: string): void {
  const runtimeDir = resolveWorkspaceContract().paths.runtimeDir;
  const outboxBase = join(runtimeDir, OUTBOX_DIR_NAME);
  ensurePrivateDir(runtimeDir);
  ensurePrivateDir(outboxBase);
  removeOutboxDirIfPresent(outboxPath, true);
  removeOutboxDirIfPresent(`${outboxPath}.human`, true);
  removeOutboxDirIfPresent(`${outboxPath}.internal`);
  ensurePrivateDir(outboxPath);
  // An interrupted internal turn may have left human reservations in its backup.
  // Relocate the excluded subtree, freeing the fixed backup name for the next turn.
  const backup = `${outboxPath}.human`;
  const held = join(backup, RICH_RESERVED_DIR);
  if (existsSync(held)) {
    const destination = join(outboxPath, RICH_RESERVED_DIR);
    ensurePrivateDir(destination);
    renameSync(held, join(destination, randomUUID()));
    removeOutboxDirIfPresent(backup);
  }
}

/** Check whether a child process has exited (by exit code or signal). */
export function hasExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

/**
 * Read the startup stderr buffered on a Pi child by `spawnPiRpcSession`. Returns
 * "" before any stderr arrived or when a mock child has no accessor. Used by
 * the spawn-failure classifier to detect a deterministic exact-path open error.
 */
function piStartupStderr(child: ChildProcess): string {
  const reader = (child as unknown as PiStartupDiagnostics).piStartupStderr;
  return typeof reader === "function" ? reader() : "";
}

export interface ActiveSession {
  child: ChildProcess;
  sessionId: string;
  /** Exact durable transcript binding; populated by the exact-path lifecycle. */
  sessionFile?: string;
  workspaceRealpath?: string;
  /** Durable recovery notice retained until the transport confirms delivery. */
  pendingRecoveryNotice?: PendingSessionRecoveryNotice;
  workerRollback?: true;
  agentId: string;
  /** Provider is retained temporarily for status/reporting while runtime is Pi-only. */
  provider: "pi";
  /** Spawn-time Pi model after normalization. */
  model: string;
  /** Spawn-time thinking configuration used by the runtime signature. */
  thinking?: AgentConfig["thinking"];
  effortOverride?: NativeEffortLevel;
  /** Set when this child started with effort inheritance only. */
  effortReadOnly?: boolean;
  queue: PQueue;
  idleTimer: ReturnType<typeof setTimeout> | null;
  /** Idle timeout baked at spawn time from config. */
  idleTimeoutMs: number;
  lastActivity: number;
  /** Timestamp when current turn started processing, null if idle. */
  processingStartedAt: number | null;
  /** Timestamp of last successful response (result received). */
  lastSuccessAt: number | null;
  /** Number of times this session's subprocess was restarted. */
  restartCount: number;
  /** Per-session outbox directory for file delivery. */
  outboxPath: string;
  /** Correlated steer requests still owned by the bot pending Pi response. */
  pendingSteers: Map<string, PendingSteer>;
  /** Resolves when the turn reader releases stdout; retained through delivery. */
  turnReaderDone?: Promise<void>;
  /** Keeps the prompt queue held through control confirmation and restoration. */
  effortControlDone?: Promise<void>;
  internalTurn?: boolean;
  internalCleanup?: Promise<void>;
  outputIsolationFailed?: boolean;
}

export interface PendingSteer {
  resolve: (acknowledged: boolean) => void;
  onEnqueued?: () => void;
  enqueued: boolean;
}

export interface SessionHealth {
  pid: number | null;
  alive: boolean;
  agentId: string;
  sessionId: string;
  provider: "pi";
  model: string;
  thinking?: AgentConfig["thinking"];
  idleMs: number;
  /** Milliseconds since current turn started, or null if not processing. */
  processingMs: number | null;
  /** Timestamp of last successful response, or null if none yet. */
  lastSuccessAt: number | null;
  restartCount: number;
}

interface SessionRuntimeSignature {
  provider: "pi";
  model: string;
  thinking?: AgentConfig["thinking"];
}

interface PreparedSessionBinding {
  binding: InteractiveSessionBinding;
  state: BoundSessionState;
  /** A pending notice means this binding is already the one allowed replacement. */
  rotationAllowed: boolean;
}

interface SessionStartup {
  generation: number;
  agentId: string;
  promise: Promise<ActiveSession>;
}

export function formatSessionRecoveryNotice(notice: PendingSessionRecoveryNotice): string {
  return `I could not resume session ${notice.failedSessionId}. I started replacement session ${notice.replacementSessionId} and will continue your message there automatically.`;
}

function sessionRuntimeSignature(agent: AgentConfig): SessionRuntimeSignature {
  return {
    provider: "pi",
    model: normalizePiModel(agent.model),
    thinking: agent.thinking,
  };
}

function normalizedSessionModel(agent: AgentConfig): string {
  return sessionRuntimeSignature(agent).model;
}

function runtimeSignatureChanged(session: ActiveSession, agent: AgentConfig): boolean {
  const current = sessionRuntimeSignature(agent);
  return (
    session.provider !== current.provider ||
    session.model !== current.model ||
    session.thinking !== current.thinking
  );
}

function formatRuntimeSignature(signature: Pick<SessionRuntimeSignature, "provider" | "model" | "thinking">): string {
  return `provider=${signature.provider} model=${signature.model} thinking=${signature.thinking ?? "default"}`;
}

/**
 * Wait for a child process to emit 'spawn' (successful start).
 * Rejects if the process emits 'error', exits early, or times out.
 */
export function waitForSpawn(child: ChildProcess, timeoutMs: number = STARTUP_TIMEOUT_MS): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      removeListeners();
      child.kill("SIGKILL");
      reject(new Error(`Pi subprocess did not start within ${timeoutMs}ms`));
    }, timeoutMs);

    function removeListeners() {
      clearTimeout(timer);
      child.removeListener("spawn", onSpawn);
      child.removeListener("error", onError);
      child.removeListener("exit", onExit);
    }

    function onSpawn() {
      removeListeners();
      resolve();
    }

    function onError(err: Error) {
      removeListeners();
      reject(new Error(`Pi subprocess failed to start: ${err.message}`));
    }

    function onExit(code: number | null, signal: string | null) {
      removeListeners();
      reject(new Error(`Pi subprocess exited during startup: code=${code} signal=${signal}`));
    }

    child.once("spawn", onSpawn);
    child.once("error", onError);
    child.once("exit", onExit);
  });
}

export class SessionManager {
  private active: Map<string, ActiveSession> = new Map();
  private readonly workerRoutes = new Map<string, NonNullable<AgentConfig["workerRuntime"]>>();
  private readonly workerTurns = new Map<string, { client?: AgentRuntimeClient }>();
  private acceptingSessionWork = true;
  /** Restart counts survive crash recovery (active.delete) so they accumulate. */
  private restartCounts: Map<string, number> = new Map();
  /** Per-chat active-session teardown barrier before shared dirs can be reused. */
  private sessionTeardowns: Map<string, Promise<void>> = new Map();
  /**
   * Per-chat startup generation. `destroySession` (/clean) bumps it; an in-flight
   * `getOrCreateSession` captures it at entry and re-checks before persisting, so
   * older startup work cannot re-create state a clean just removed.
   */
  private sessionGenerations: Map<string, number> = new Map();
  /** Coalesce one same-generation startup per transport lane. */
  private sessionStartups: Map<string, SessionStartup> = new Map();
  private effortOperations = new Map<string, Promise<unknown>>();
  private effortWaiters = new Map<string, { session: ActiveSession; resolve: (result: EffortResult) => void }>();
  private store: SessionStore;
  private loadConfig: () => BotConfig;
  private loadControlConfig: () => BotConfig;
  private getTelegramBindings: () => TelegramBinding[];
  private telegramBindingReload?: TelegramBindingReload;
  private logDir: string;
  private startupTimeoutMs: number;
  private transport?: ReturnType<typeof collaborationTransport>;
  private topicController?: PrivateTopicController;
  private humanWorkPending: (chatId: string) => boolean = () => false;
  private humanInputs = new Map<string, number>();

  constructor(
    loadConfig: () => BotConfig,
    storePath?: string,
    logDir?: string,
    options?: { startupTimeoutMs?: number; initialConfig?: BotConfig; telegramBindingReload?: TelegramBindingReload; loadControlConfig?: () => BotConfig },
  ) {
    this.loadConfig = loadConfig;
    this.loadControlConfig = options?.loadControlConfig ?? loadConfig;
    this.telegramBindingReload = options?.telegramBindingReload;
    // Validate config at boot — fail fast if config is broken
    const startupConfig = options?.initialConfig ?? loadConfig();
    const startupBindings = startupConfig.bindings;
    this.getTelegramBindings = this.telegramBindingReload?.getBindings ?? (() => startupBindings);
    this.transport = collaborationTransport(startupConfig);
    for (const [agentId, agent] of Object.entries(startupConfig.agents)) {
      if (agent.workerRuntime) this.workerRoutes.set(agentId, { ...agent.workerRuntime });
    }
    this.store = new SessionStore(storePath);
    this.store.migrateLegacySessions(startupConfig);
    this.logDir = logDir ?? LOG_DIR;
    this.startupTimeoutMs = options?.startupTimeoutMs ?? STARTUP_TIMEOUT_MS;
  }

  setHumanWorkPending(pending: (chatId: string) => boolean): void {
    this.humanWorkPending = pending;
  }

  setTopicController(controller: PrivateTopicController | undefined): void { this.topicController = controller; }

  disableTopicTransport(): void {
    if (this.transport?.topicOnly) this.transport = undefined;
  }

  isWorkerLane(chatId: string, agentId?: string): boolean {
    const stored = this.store.getSession(chatId);
    if (this.workerTurns.has(chatId)) return true;
    if (stored?.bindingState === "bound" && stored.workerRollback && (agentId === undefined || agentId === stored.agentId)) return false;
    return (agentId !== undefined && this.workerRoutes.has(agentId))
      || (stored !== undefined && (stored.bindingState === "worker" || this.workerRoutes.has(stored.agentId)));
  }

  private assertLocalLane(chatId: string, agentId?: string): void {
    if (this.isWorkerLane(chatId, agentId)) {
      throw new AgentRuntimeError("unsupported_route", "This operation is unavailable for worker-routed sessions. The existing binding was retained.");
    }
  }

  private assertUnchangedWorkerRoute(chatId: string, agentId: string, config: BotConfig): void {
    const stored = this.store.getSession(chatId);
    if (stored?.bindingState === "bound" && stored.workerRollback && stored.agentId === agentId) return;
    if (config.agents[agentId]?.workerRuntime || (stored && config.agents[stored.agentId]?.workerRuntime)) {
      throw new AgentRuntimeError("route_changed", WORKER_ROUTE_CHANGED);
    }
  }

  /** Read-only inventory joined to current routing; no session identity is persisted in topic data. */
  inspectKnownTopics(botId: number, chatId: number): Array<{ topic: TopicRecord; agentId?: string; session?: Pick<BoundSessionState, "sessionId" | "sessionFile"> }> {
    const controller = this.topicController;
    if (!controller || controller.currentBotId() !== botId) return [];
    const config = this.getFreshConfig();
    if (!config.privateTopics?.enabled) return [];
    const sessions = this.store.getAllSessions();
    return controller.store.list().flatMap(topic => {
      if (topic.botId !== botId || topic.chatId !== chatId) return [];
      const binding = resolveBinding(chatId, config.bindings, topic.topicId);
      const agentId = binding?.kind === "dm" && config.agents[binding.agentId] ? binding.agentId : undefined;
      const lane = `${chatId}:${topic.topicId}`;
      const current = sessions[lane];
      const session = agentId && !this.isWorkerLane(lane, agentId) && !config.agents[agentId]?.workerRuntime
        && current?.bindingState === "bound" && current.agentId === agentId
        ? { sessionId: current.sessionId, sessionFile: current.sessionFile } : undefined;
      return [{ topic, agentId, session }];
    });
  }

  /** Join metadata to today's routed session; the inventory never copies session identity. */
  resolveTopicSource(source: Address): (TopicTarget & { agentId: string; sessionId: string }) | undefined {
    if (source.kind !== "session" || process.env.PI_EXTENSIONS_DISABLED === "1") return;
    const config = this.getFreshConfig();
    const botId = this.topicController?.currentBotId();
    if (botId === undefined) return;
    const entries = Object.entries(this.store.getAllSessions()).filter(([, state]) => state.bindingState === "bound" && state.sessionId === source.id);
    if (entries.length !== 1) return;
    const [lane, state] = entries[0];
    const match = /^(\d+):(\d+)$/.exec(lane);
    if (!match || !config.agents[state.agentId] || config.agents[state.agentId].workerRuntime
      || this.isWorkerLane(lane, state.agentId) || this.active.get(lane)?.internalTurn) return;
    const target = { botId, chatId: Number(match[1]), topicId: Number(match[2]) };
    if (!this.topicController?.eligible(target, config) || resolveBinding(target.chatId, config.bindings, target.topicId)?.agentId !== state.agentId) return;
    return { ...target, agentId: state.agentId, sessionId: source.id };
  }

  async topicContext(source: Address): Promise<unknown> {
    const target = this.resolveTopicSource(source);
    if (!target) return { status: "unavailable" };
    const context = await this.topicController!.context(target);
    const current = this.resolveTopicSource(source);
    return current && current.botId === target.botId && current.chatId === target.chatId && current.topicId === target.topicId && current.agentId === target.agentId
      ? context : { status: "unavailable" };
  }

  topicApply(source: Address, request: TopicApply): unknown {
    const target = this.resolveTopicSource(source);
    if (!target) return { status: "unavailable" };
    return this.topicController!.apply(target, request, () => {
      const current = this.resolveTopicSource(source);
      return !!current && current.botId === target.botId && current.chatId === target.chatId && current.topicId === target.topicId && current.agentId === target.agentId;
    });
  }

  /** Reserve a lane while an incoming human message is staged (e.g. media download). */
  holdHumanInput(chatId: string): () => void {
    this.humanInputs.set(chatId, (this.humanInputs.get(chatId) ?? 0) + 1);
    // Reservation can precede mention/binding filtering. Only accepted input
    // handlers should touch activity; unrelated chatter must not extend idle.
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const count = (this.humanInputs.get(chatId) ?? 1) - 1;
      if (count) this.humanInputs.set(chatId, count);
      else {
        this.humanInputs.delete(chatId);
        // Resume reclamation if the idle deadline elapsed during staging.
        // Preserve a live deadline and lastActivity for filtered chatter.
        const session = this.active.get(chatId);
        if (session && session.idleTimer === null) this.resetIdleTimer(chatId);
      }
    };
  }

  private hasHumanWork(chatId: string): boolean {
    return this.humanInputs.has(chatId) || this.humanWorkPending(chatId);
  }

  private configuredCollaborationThreads(config: BotConfig): Map<string, string> {
    const threads = new Map<string, string>();
    for (const binding of config.bindings) {
      const topics = [binding.topicId, ...(binding.topics ?? []).map(topic => topic.topicId)];
      for (const topic of topics) {
        const resolved = resolveBinding(binding.chatId, config.bindings, topic);
        if (resolved) threads.set(`${binding.chatId}${topic === undefined ? "" : `:${topic}`}`, resolved.agentId);
      }
    }
    return threads;
  }

  collaborationEndpoints(): Endpoint[] {
    const fresh = this.getFreshConfig();
    const config = this.telegramBindingReload?.withGroupBindings(fresh) ?? fresh;
    const threads = this.configuredCollaborationThreads(config);
    const sessions: Endpoint[] = [];
    for (const [lane, state] of Object.entries(this.store.getAllSessions())) {
      if (!config.agents[state.agentId] || config.agents[state.agentId].workerRuntime || this.isWorkerLane(lane, state.agentId)) continue;
      if (!lane.startsWith("collaboration:")) threads.set(lane, state.agentId);
      if (state.bindingState === "bound") sessions.push({ address: { kind: "session", id: state.sessionId }, label: state.agentId });
    }
    return [
      ...Object.keys(config.agents)
        .filter(id => !this.workerRoutes.has(id) && !config.agents[id].workerRuntime)
        .map(id => ({ address: { kind: "agent" as const, id }, label: id })),
      ...[...threads].filter(([id, agentId]) => !this.isWorkerLane(id, agentId) && !config.agents[agentId]?.workerRuntime)
        .map(([id, agentId]) => ({ address: { kind: "thread" as const, id }, label: agentId })),
      ...sessions,
    ];
  }

  async deliverCollaboration(message: Delivery, consumed: () => void): Promise<void> {
    if (process.env.PI_EXTENSIONS_DISABLED === "1") throw new CollaborationDeliveryError("rejected", "bot collaboration extension is disabled");
    let lane: string;
    let agentId: string;
    let expected: string | undefined;
    let session: ActiveSession;
    let generation: number;
    try {
      const fresh = this.getFreshConfig();
      const config = this.telegramBindingReload?.withGroupBindings(fresh) ?? fresh;
      const states = this.store.getAllSessions();
      if (message.to.kind === "agent") {
        agentId = message.to.id;
        lane = `collaboration:${message.conversation}:${agentId}`;
      } else if (message.to.kind === "thread") {
        lane = message.to.id;
        if (lane.startsWith("collaboration:")) throw new Error("Consultations are not logical threads");
        // Stored Telegram topics can inherit a chat-wide fallback without
        // appearing in the explicitly configured topic list.
        const telegramLane = states[lane] && /^(-?\d+)(?::(\d+))?$/.exec(lane);
        const configured = telegramLane
          ? resolveBinding(Number(telegramLane[1]), config.bindings,
            telegramLane[2] === undefined ? undefined : Number(telegramLane[2]))?.agentId
          : this.configuredCollaborationThreads(config).get(lane);
        agentId = states[lane]?.agentId ?? configured!;
        if (configured && configured !== agentId) throw new Error("Thread owner binding changed");
      } else if (message.to.kind === "session") {
        const entry = Object.entries(states).find(([, state]) => state.bindingState === "bound" && state.sessionId === message.to.id);
        if (!entry) throw new Error("Exact target reset or unavailable");
        lane = entry[0];
        agentId = entry[1].agentId;
      } else throw new Error("Terminal delivery belongs to its extension");
      if (!agentId || !config.agents[agentId]) throw new Error("Target agent unavailable");
      if (config.agents[agentId].workerRuntime || this.isWorkerLane(lane, agentId)) {
        throw new CollaborationDeliveryError("rejected", "collaboration is unavailable for worker-routed sessions");
      }
      const stored = states[lane];
      if (stored && stored.bindingState !== "bound") throw new Error("Target requires owner recovery");
      expected = stored?.sessionId;
      generation = this.sessionGenerations.get(lane) ?? 0;
      await this.waitForHumanWork(lane, message.expires);
      if ((this.sessionGenerations.get(lane) ?? 0) !== generation) throw new Error("Target reset");
      session = await this.getOrCreateSession(lane, agentId, expected, true);
      if ((this.sessionGenerations.get(lane) ?? 0) !== generation || (expected && session.sessionId !== expected)) throw new Error("Target reset");
    } catch (error) {
      if (error instanceof CollaborationDeliveryError) throw error;
      throw new CollaborationDeliveryError("rejected", "target unavailable, reset, or requires owner recovery");
    }
    // Replies address the continuing context, never an agent/thread alias.
    message.to = { kind: "session", id: session.sessionId };
    for (;;) {
      await this.waitForHumanWork(lane, message.expires);
      try {
        for await (const _line of this.sendSessionMessage(lane, agentId, collaborationPrompt(message), {
          internal: true, expectedSession: session, expires: message.expires, consumed,
        })) { /* Internal output has no transport relay. */ }
        return;
      } catch (error) {
        // Human input arrived between the admission check and taking the queue.
        // This exception is raised strictly before any Pi prompt is sent.
        if (error instanceof HumanInputPendingError) continue;
        throw error;
      }
    }
  }

  private async waitForHumanWork(chatId: string, expires: number): Promise<void> {
    for (;;) {
      if (!this.acceptingSessionWork) throw new CollaborationDeliveryError("disconnected", "bot is shutting down");
      if (Date.now() >= expires) throw new CollaborationDeliveryError("expired", "delivery expired before consumption");
      if (!this.hasHumanWork(chatId)) return;
      await new Promise(resolve => setTimeout(resolve, Math.min(25, Math.max(1, expires - Date.now()))));
    }
  }

  /** Group session startup can use the last usable config from the running transport. */
  private getFreshConfig(chatId?: string): BotConfig {
    if (this.telegramBindingReload && chatId && /^-\d+(?::\d+)?$/.test(chatId)) {
      return this.telegramBindingReload.loadGroupConfig();
    }
    try {
      const config = this.loadConfig();
      log.debug("session-manager", "config: reload ok");
      return config;
    } catch (err) {
      log.error("session-manager", `config: reload failed: ${(err as Error).message}`);
      throw err;
    }
  }

  /** Build a SessionState snapshot for persisting to the store. */
  private toSessionState(chatId: string, session: ActiveSession): SessionState {
    const common = {
      chatId,
      agentId: session.agentId,
      provider: session.provider,
      model: session.model,
      thinking: session.thinking,
      ...(session.effortOverride === undefined ? {} : { effortOverride: session.effortOverride }),
      lastActivity: session.lastActivity,
    };
    if (session.sessionFile && session.workspaceRealpath) {
      return {
        bindingState: "bound",
        sessionId: session.sessionId,
        sessionFile: session.sessionFile,
        workspaceRealpath: session.workspaceRealpath,
        ...(session.workerRollback ? { workerRollback: true as const } : {}),
        ...(session.pendingRecoveryNotice
          ? { pendingRecoveryNotice: session.pendingRecoveryNotice }
          : {}),
        ...common,
      };
    }
    return {
      bindingState: "legacy-unresolved",
      failedSessionId: session.sessionId,
      legacyFailure: "missing",
      ...common,
    };
  }

  /** Assert Pi's correlated startup identity against the durable exact binding. */
  private async assertPiStartupIdentity(
    child: ChildProcess,
    binding: Pick<InteractiveSessionBinding, "sessionId" | "sessionFile">,
  ): Promise<void> {
    const stdout = child.stdout;
    if (!stdout || hasExited(child)) {
      throw new Error("Pi subprocess exited before startup identity was verified");
    }

    // Read stdout directly with an abortable listener rather than an
    // async-generator over stdout.iterator(): a generator early-return/timeout
    // leaves a queued return() blocked behind a pending next() on an
    // alive-but-idle stdout (destroyOnReturn:false never forces it to settle),
    // which would wedge session creation forever. `on(...)` removes its stdout
    // listeners synchronously on abort/return, and `close` ends the read when
    // the stream closes; a child 'exit' aborts promptly as a backstop.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.startupTimeoutMs);
    const onExit = () => controller.abort();
    child.once("exit", onExit);
    const splitter = new NewlineOnlyJsonlSplitter();
    const responseId = `minime-startup-${randomUUID()}`;
    try {
      const chunks = on(stdout, "data", { signal: controller.signal, close: ["close"] });
      // A previous identity check explicitly paused stdout. Adding another data
      // listener alone does not resume that stream (fresh/inactive targets).
      stdout.resume();
      sendPiGetState(child, responseId);
      for await (const [chunk] of chunks) {
        for (const record of splitter.push(chunk as Buffer)) {
          const identity = parsePiStartupIdentityRecord(child, record, responseId);
          if (identity) {
            assertPiSessionIdentityMatchesBinding(binding, identity);
            return;
          }
        }
      }
      throw new Error("Pi startup ended before the exact session identity was reported");
    } catch (err) {
      if (err instanceof PiStartupBlockingUiError) {
        throw err;
      }
      if (controller.signal.aborted && !hasExited(child)) {
        throw new Error(
          `Pi did not report the exact session identity within ${this.startupTimeoutMs}ms`,
          { cause: err },
        );
      }
      throw err;
    } finally {
      clearTimeout(timer);
      child.removeListener("exit", onExit);
      controller.abort();
      // Hand stdout back idle (no flowing listeners) so the next per-message
      // readPiStream takes over cleanly; buffered chunks survive the pause.
      stdout.pause();
    }
  }

  private hasPiExactOpenRejectedSignal(
    child: ChildProcess,
    binding: InteractiveSessionBinding,
  ): boolean {
    return piStartupStderr(child).includes(
      `Error: Session file is not a valid pi session: ${binding.sessionFile}`,
    );
  }

  private async terminateStartupChild(child: ChildProcess): Promise<void> {
    if (hasExited(child)) return;
    if (!child.killed) {
      child.kill("SIGKILL");
    }
    if (hasExited(child)) return;
    await new Promise<void>((resolve) => {
      let timer: ReturnType<typeof setTimeout>;
      const done = () => {
        clearTimeout(timer);
        child.removeListener("exit", done);
        resolve();
      };
      timer = setTimeout(done, 1_000);
      child.once("exit", done);
    });
  }

  private async waitForPiExactOpenRejectionSettle(
    child: ChildProcess,
    binding: InteractiveSessionBinding,
  ): Promise<void> {
    if (this.hasPiExactOpenRejectedSignal(child, binding)) return;
    await new Promise<void>((resolve) => {
      let timer: ReturnType<typeof setTimeout>;
      let poll: ReturnType<typeof setInterval>;
      const done = () => {
        clearTimeout(timer);
        clearInterval(poll);
        resolve();
      };
      timer = setTimeout(done, PI_EXACT_OPEN_REJECTION_SETTLE_MS);
      poll = setInterval(() => {
        if (this.hasPiExactOpenRejectedSignal(child, binding)) done();
      }, 5);
    });
  }

  private async waitForSessionTeardown(chatId: string): Promise<void> {
    for (;;) {
      const teardown = this.sessionTeardowns.get(chatId);
      if (!teardown) return;
      await teardown;
    }
  }

  private async runSessionTeardown(chatId: string, teardown: () => Promise<void>): Promise<void> {
    const previous = this.sessionTeardowns.get(chatId);
    const current = (async () => {
      if (previous) {
        await previous;
      }
      await teardown();
    })();
    this.sessionTeardowns.set(chatId, current);
    try {
      await current;
    } finally {
      if (this.sessionTeardowns.get(chatId) === current) {
        this.sessionTeardowns.delete(chatId);
      }
    }
  }

  private cleanupSessionFiles(
    chatId: string,
    outboxPath: string,
    mediaCleanup: "all" | "stale",
  ): void {
    try {
      removeOutboxDirIfPresent(outboxPath, true);
      removeOutboxDirIfPresent(`${outboxPath}.human`, true);
      removeOutboxDirIfPresent(`${outboxPath}.internal`);
    } catch {
      // Ignore cleanup errors
    }
    try {
      if (mediaCleanup === "stale") {
        cleanupStaleSessionMedia(chatId);
      } else {
        cleanupSessionMediaDir(chatId);
      }
    } catch {
      // Ignore cleanup errors
    }
  }

  private async waitForSessionChildExit(session: ActiveSession, chatId: string): Promise<void> {
    if (hasExited(session.child)) return;
    if (!session.child.killed) {
      session.child.kill("SIGTERM");
    }
    if (hasExited(session.child)) return;

    await new Promise<void>((resolve) => {
      let gracefulTimer: ReturnType<typeof setTimeout>;
      let killTimer: ReturnType<typeof setTimeout>;
      const done = () => {
        clearTimeout(gracefulTimer);
        clearTimeout(killTimer);
        session.child.removeListener("exit", done);
        resolve();
      };
      gracefulTimer = setTimeout(() => {
        if (!hasExited(session.child)) {
          session.child.kill("SIGKILL");
        }
      }, 5000);
      killTimer = setTimeout(() => {
        if (!hasExited(session.child)) {
          log.error("session-manager", `Subprocess did not exit after SIGKILL for chat ${chatId}`);
        }
        done();
      }, 6000);
      session.child.once("exit", done);
    });
  }

  private boundState(
    chatId: string,
    agentId: string,
    agent: AgentConfig,
    binding: InteractiveSessionBinding,
    pendingRecoveryNotice?: PendingSessionRecoveryNotice,
  ): BoundSessionState {
    return {
      bindingState: "bound",
      sessionId: binding.sessionId,
      sessionFile: binding.sessionFile,
      workspaceRealpath: binding.workspaceRealpath,
      chatId,
      agentId,
      provider: "pi",
      model: normalizedSessionModel(agent),
      ...(agent.thinking === undefined ? {} : { thinking: agent.thinking }),
      lastActivity: Date.now(),
      ...(pendingRecoveryNotice ? { pendingRecoveryNotice } : {}),
    };
  }

  private publishPreseededBinding(
    chatId: string,
    agentId: string,
    agent: AgentConfig,
    expected: SessionState | undefined,
    location: ReturnType<typeof resolveInteractiveSessionLocation>,
    pendingRecovery?: Pick<PendingSessionRecoveryNotice, "failedSessionId" | "reason">,
  ): PreparedSessionBinding {
    const binding = preseedInteractiveSessionBinding(location);
    const notice = pendingRecovery
      ? {
        ...pendingRecovery,
        replacementSessionId: binding.sessionId,
      }
      : undefined;
    const state = this.boundState(chatId, agentId, agent, binding, notice);
    if (expected?.bindingState === "bound" && expected.agentId === agentId) {
      if (expected.workerRollback) state.workerRollback = true;
      if (expected.effortOverride !== undefined) state.effortOverride = expected.effortOverride;
    }
    if (!this.store.compareAndSetSession(chatId, expected, state)) {
      throw new Error(`Session binding changed concurrently for chat ${chatId}`);
    }
    if (notice) {
      try { cleanupStaleSessionMedia(chatId); } catch { /* ignore */ }
      log.warn(
        "session-manager",
        `could not open Pi session ${notice.failedSessionId} (${notice.reason}) — rotated to ${notice.replacementSessionId}`,
      );
      piSessionResumeDiscarded.inc({ agent_id: agentId });
    }
    return { binding, state, rotationAllowed: notice === undefined };
  }

  private prepareSessionBinding(
    chatId: string,
    agentId: string,
    agent: AgentConfig,
    config: BotConfig,
    strict = false,
  ): PreparedSessionBinding {
    const location = resolveInteractiveSessionLocation(agent);
    const stored = this.store.getSession(chatId);

    if (!stored) {
      if (strict) throw new Error("Exact target reset");
      return this.publishPreseededBinding(chatId, agentId, agent, undefined, location);
    }

    if (stored.bindingState === "worker") throw new Error("Worker binding requires its exact worker route");
    if (strict && (stored.bindingState !== "bound" || stored.agentId !== agentId)) throw new Error("Exact target changed");
    if (stored.bindingState === "legacy-unresolved") {
      return this.publishPreseededBinding(
        chatId,
        agentId,
        agent,
        stored,
        location,
        { failedSessionId: stored.failedSessionId, reason: "legacy-unresolved" },
      );
    }

    const agentDeleted = !(stored.agentId in config.agents);
    if (stored.agentId !== agentId || agentDeleted) {
      const reason = agentDeleted
        ? `agent "${stored.agentId}" no longer exists`
        : `agentId changed from "${stored.agentId}" to "${agentId}"`;
      log.warn("session-manager", `Replacing stored session for chat ${chatId}: ${reason}`);
      try { cleanupStaleSessionMedia(chatId); } catch { /* ignore */ }
      return this.publishPreseededBinding(
        chatId,
        agentId,
        agent,
        stored,
        location,
        stored.pendingRecoveryNotice
          ? {
            failedSessionId: stored.pendingRecoveryNotice.failedSessionId,
            reason: stored.pendingRecoveryNotice.reason,
          }
          : undefined,
      );
    }

    const inspection = inspectInteractiveSessionBinding(
      location,
      stored.sessionFile,
      stored.sessionId,
    );
    if (!inspection.valid) {
      if (strict) throw new Error("Exact target is not usable");
      if (stored.pendingRecoveryNotice) {
        throw new Error(
          `Replacement Pi session ${stored.sessionId} is not usable: ${inspection.reason}`,
        );
      }
      return this.publishPreseededBinding(
        chatId,
        agentId,
        agent,
        stored,
        location,
        { failedSessionId: stored.sessionId, reason: inspection.reason },
      );
    }

    try {
      assertInteractiveSessionBindingOpenable(inspection.binding);
    } catch (error) {
      if (strict) throw new Error("Exact target cannot be opened", { cause: error });
      if (stored.pendingRecoveryNotice) {
        throw new Error(
          `Replacement Pi session ${stored.sessionId} is not usable: exact-open-rejected`,
          { cause: error },
        );
      }
      return this.publishPreseededBinding(
        chatId,
        agentId,
        agent,
        stored,
        location,
        { failedSessionId: stored.sessionId, reason: "exact-open-rejected" },
      );
    }

    return {
      binding: inspection.binding,
      state: stored,
      rotationAllowed: !strict && stored.pendingRecoveryNotice === undefined,
    };
  }

  private localSpawnBindingFailure(error: unknown): InteractiveTranscriptFailure | undefined {
    const match = (error as Error).message.match(
      /^Interactive Pi session binding is not usable: (missing|unsafe|unreadable|invalid)$/,
    );
    return match?.[1] as InteractiveTranscriptFailure | undefined;
  }

  /**
   * Get or create a session for a given chatId.
   * If a session exists in memory with a live process, reuse it.
   * If a session exists in store but process is dead, reopen its exact path.
   * If no session exists, pre-seed and persist a verified binding before spawn.
   * Enforces maxConcurrentSessions via LRU eviction.
   */
  async getOrCreateSession(chatId: string, agentId: string, expectedId?: string, internal = false): Promise<ActiveSession> {
    return this.admitSession(chatId, agentId, expectedId, internal);
  }

  private effortBinding(chatId: string): TelegramBinding | undefined {
    const lane = /^(-?\d+)(?::(\d+))?$/.exec(chatId);
    if (!lane) return;
    return resolveBinding(Number(lane[1]), this.getTelegramBindings(), lane[2] === undefined ? undefined : Number(lane[2]));
  }

  private async admitSession(chatId: string, agentId: string, expectedId: string | undefined, internal: boolean, config?: BotConfig): Promise<ActiveSession> {
    this.assertLocalLane(chatId, agentId);
    if (expectedId) {
      const state = this.store.getSession(chatId);
      if (state?.bindingState !== "bound" || state.sessionId !== expectedId) throw new Error("Exact target reset");
    }
    if (!this.acceptingSessionWork) {
      throw new Error("Session manager is shutting down");
    }
    const generation = this.sessionGenerations.get(chatId) ?? 0;
    const inFlight = this.sessionStartups.get(chatId);
    if (inFlight?.generation === generation) {
      if (inFlight.agentId === agentId) {
        const session = await inFlight.promise;
        if (expectedId || !session.effortReadOnly || this.effortBinding(chatId)?.agentId !== agentId) return session;
        // The binding can be re-added while an exact, read-only reopen is starting.
      } else {
        try {
          await inFlight.promise;
        } catch {
          // A differently bound caller still gets its own serialized decision.
        }
      }
      if ((this.sessionGenerations.get(chatId) ?? 0) !== generation) {
        throw new SessionStartupSupersededError();
      }
      return this.admitSession(chatId, agentId, expectedId, internal, config);
    }

    const promise = this.startSession(chatId, agentId, expectedId, internal, config);
    const startup: SessionStartup = { generation, agentId, promise };
    this.sessionStartups.set(chatId, startup);
    try {
      return await promise;
    } finally {
      if (this.sessionStartups.get(chatId) === startup) {
        this.sessionStartups.delete(chatId);
      }
    }
  }

  private async startSession(chatId: string, agentId: string, expectedId?: string, internal = false, freshConfig?: BotConfig): Promise<ActiveSession> {
    const generation = this.sessionGenerations.get(chatId) ?? 0;
    const isStartupSuperseded = () => (this.sessionGenerations.get(chatId) ?? 0) !== generation;
    const abortSupersededStartup = async (childToTerminate?: ChildProcess): Promise<never> => {
      if (childToTerminate) {
        await this.terminateStartupChild(childToTerminate);
      }
      log.warn("session-manager", `Session startup superseded by clean for chat ${chatId}`);
      throw new SessionStartupSupersededError();
    };

    await this.waitForSessionTeardown(chatId);
    if (isStartupSuperseded()) {
      await abortSupersededStartup();
    }

    const getFreshConfig = (): BotConfig => {
      freshConfig ??= this.getFreshConfig(chatId);
      return freshConfig;
    };
    const tryGetFreshConfigForActiveSession = (): BotConfig | undefined => {
      try {
        return getFreshConfig();
      } catch {
        // A broken config must not strand an already-live session. Reuse it until
        // the config becomes valid again; new sessions still fail closed below.
        return undefined;
      }
    };

    // Check if session is active in memory
    let existing = this.active.get(chatId);
    if (existing && !hasExited(existing.child) && !existing.child.killed && !existing.child.stdout?.destroyed) {
      if (existing.agentId === agentId) {
        if (expectedId && existing.sessionId === expectedId) return existing;
        const activeConfig = tryGetFreshConfigForActiveSession();
        const activeAgent = activeConfig?.agents[agentId];
        if (activeConfig) this.assertUnchangedWorkerRoute(chatId, agentId, activeConfig);
        const needsEffortControls = existing.effortReadOnly && this.effortBinding(chatId)?.agentId === agentId;
        if (!activeConfig || (activeAgent && !runtimeSignatureChanged(existing, activeAgent) && !needsEffortControls)) {
          existing.lastActivity = Date.now();
          this.resetIdleTimer(chatId);
          return existing;
        }
        const currentSignature = activeAgent ? sessionRuntimeSignature(activeAgent) : undefined;
        const reason = needsEffortControls ? "Telegram effort controls are now available" : activeAgent
          ? `runtime config changed from ${formatRuntimeSignature(existing)} to ${formatRuntimeSignature(currentSignature!)}`
          : `agent "${agentId}" no longer exists in config`;
        if (needsEffortControls && existing.queue.pending) {
          await existing.queue.onIdle();
          if (isStartupSuperseded()) await abortSupersededStartup();
        }
        log.warn("session-manager", `Closing active session for chat ${chatId}: ${reason}`);
        await this.closeSession(chatId, { mediaCleanup: "stale" });
        if (isStartupSuperseded()) {
          await abortSupersededStartup();
        }
        existing = undefined;
      } else {
        const activeConfig = tryGetFreshConfigForActiveSession();
        if (activeConfig) this.assertUnchangedWorkerRoute(chatId, agentId, activeConfig);
        log.warn(
          "session-manager",
          `Closing active session for chat ${chatId}: agentId changed from "${existing.agentId}" to "${agentId}"`,
        );
        await this.closeSession(chatId, { mediaCleanup: "stale" });
        if (isStartupSuperseded()) {
          await abortSupersededStartup();
        }
        existing = undefined;
      }
    }

    // If we had an active entry but child is dead/dying, clean it up
    if (existing) {
      // Clear idle timer to prevent it from closing the new session
      if (existing.idleTimer) {
        clearTimeout(existing.idleTimer);
        existing.idleTimer = null;
      }
      // Ensure the child is actually dead before discarding the session;
      // a SIGTERM may have been sent (child.killed=true) but the process
      // could still be running if it ignored the signal.
      if (!hasExited(existing.child)) {
        existing.child.kill("SIGKILL");
      }
      this.active.delete(chatId);
      sessionsActive.dec();
      if (existing.internalCleanup) await existing.internalCleanup;
    }
    if (isStartupSuperseded()) {
      await abortSupersededStartup();
    }

    // Reload config fresh — pick up any changes to agents/sessionDefaults
    freshConfig = getFreshConfig();
    this.assertUnchangedWorkerRoute(chatId, agentId, freshConfig);
    const agent = freshConfig.agents[agentId];
    if (!agent) {
      throw new Error(`Unknown agent: ${agentId}`);
    }

    // Check if we need to evict
    await this.evictIfNeeded(freshConfig, internal);
    if (isStartupSuperseded()) {
      await abortSupersededStartup();
    }

    // Crash backoff: prevent rapid crash→spawn→crash loops
    const prevCrashCount = this.restartCounts.get(chatId) ?? 0;
    if (prevCrashCount >= MAX_CRASH_RESTARTS) {
      log.error("session-manager", `Session for chat ${chatId} blocked after ${prevCrashCount} consecutive crashes — use /reconnect to unblock`);
      throw new Error(`Session blocked: ${prevCrashCount} consecutive crashes for chat ${chatId}`);
    }
    if (prevCrashCount > 0) {
      const delayMs = Math.min(CRASH_BACKOFF_BASE_MS * 2 ** (prevCrashCount - 1), MAX_CRASH_BACKOFF_MS);
      log.warn("session-manager", `Crash backoff: ${delayMs}ms for chat ${chatId} (crash #${prevCrashCount})`);
      await new Promise(resolve => setTimeout(resolve, delayMs));
      if (isStartupSuperseded()) {
        await abortSupersededStartup();
      }
    }

    // Ensure media directory exists (do NOT wipe: a photo may have been
    // downloaded into it moments before this spawn was triggered).
    // Cleanup happens on session close, crash recovery, and via the global cap.
    // It is idempotent and non-destructive, so it is safe even for a startup
    // that a later generation check supersedes. The destructive
    // prepareOutboxDir(chatId) is deferred until AFTER the generation guard.
    ensureSessionMediaDir(chatId);

    const outboxPath = outboxDir(chatId);
    const telegramLane = /^(-?\d+)(?::(\d+))?$/.exec(chatId);
    const telegramBinding = telegramLane && resolveBinding(Number(telegramLane[1]), freshConfig.bindings,
      telegramLane[2] === undefined ? undefined : Number(telegramLane[2]));
    const telegramRichAnswers = !!telegramBinding;
    const topicBotId = this.topicController?.currentBotId();
    const privateTopicPolicy = !!this.transport && process.env.PI_EXTENSIONS_DISABLED !== "1" && topicBotId !== undefined && !!telegramLane?.[2] &&
      topicScopeEnabled(freshConfig, { botId: topicBotId, chatId: Number(telegramLane[1]), topicId: Number(telegramLane[2]) }) &&
      telegramBinding?.agentId === agentId;
    const transportEnabled = !!this.transport && (!this.transport.topicOnly || privateTopicPolicy);
    const extensionOptions: PiSpawnExtensionOptions | undefined = transportEnabled
      ? { extraExtensions: freshConfig.piExtraExtensions, collaboration: true }
      : freshConfig.piExtraExtensions === undefined ? undefined : { extraExtensions: freshConfig.piExtraExtensions };
    const runtimeEnvOptions: PiSpawnRuntimeEnvOptions = { askCallerAgentId: agentId, fastThreadKey: chatId, outboxPath, ...(privateTopicPolicy ? { privateTopicPolicy: true } : {}), ...(telegramRichAnswers ? { telegramRichAnswers: true } : {}) };
    let prepared = this.prepareSessionBinding(chatId, agentId, agent, freshConfig, Boolean(expectedId));
    if (isStartupSuperseded()) {
      await abortSupersededStartup();
    }

    let child: ChildProcess | undefined;
    for (;;) {
      try {
        runtimeEnvOptions.sessionEffort = {
          provider: PI_PROVIDER, model: normalizedSessionModel(agent), inherited: agent.thinking,
          ...(this.effortBinding(chatId)?.agentId === agentId ? { override: prepared.state.effortOverride } : { readOnly: true }),
        };
        child = spawnPiRpcSession(agent, prepared.binding, extensionOptions, transportEnabled
          ? { ...runtimeEnvOptions, collaborationSession: prepared.binding.sessionId, collaborationSocket: this.transport!.socketPath, ...(this.transport!.topicOnly ? { collaborationTopicOnly: true } : {}) }
          : runtimeEnvOptions);
        await waitForSpawn(child, this.startupTimeoutMs);
        if (isStartupSuperseded()) {
          throw new SessionStartupSupersededError();
        }

        // Prevent EPIPE from becoming uncaughtException when the subprocess
        // dies — wired before any capture write so a racing child death on the
        // get_state stdin write is logged, not thrown.
        child.stdin?.on("error", (err) => {
          log.error("session-manager", `stdin error for chat ${chatId}: ${err.message}`);
        });

        await this.assertPiStartupIdentity(child, prepared.binding);
        break;
      } catch (err) {
        if (err instanceof SessionStartupSupersededError || isStartupSuperseded()) {
          await abortSupersededStartup(child);
        }

        if (child) {
          await this.waitForPiExactOpenRejectionSettle(child, prepared.binding);
          await this.terminateStartupChild(child);
        }
        if (isStartupSuperseded()) {
          await abortSupersededStartup(child);
        }

        const exactOpenRejected = child !== undefined
          && this.hasPiExactOpenRejectedSignal(child, prepared.binding);
        const localFailure = child === undefined
          ? this.localSpawnBindingFailure(err)
          : exactOpenRejected
            ? undefined
            : (() => {
              const inspection = inspectInteractiveSessionBinding(
                prepared.binding,
                prepared.binding.sessionFile,
                prepared.binding.sessionId,
              );
              return inspection.valid ? undefined : inspection.reason;
            })();
        if (prepared.rotationAllowed && (localFailure || exactOpenRejected)) {
          const reason: SessionRecoveryReason = localFailure ?? "exact-open-rejected";
          prepared = this.publishPreseededBinding(
            chatId,
            agentId,
            agent,
            prepared.state,
            resolveInteractiveSessionLocation(agent),
            { failedSessionId: prepared.binding.sessionId, reason },
          );
          child = undefined;
          continue;
        }

        // Increment crash count so startup failures contribute to backoff
        const count = (this.restartCounts.get(chatId) ?? 0) + 1;
        this.restartCounts.set(chatId, count);
        log.error("session-manager", `Startup failure for chat ${chatId} (crash #${count}): ${(err as Error).message}`);
        throw err;
      }
    }

    // Pipe stderr to log file (on the child that ultimately started).
    if (!child) {
      throw new Error("Pi startup completed without a child process");
    }
    this.setupStderrLogging(chatId, child);

    // Restart/crash count accumulates via setupCrashRecovery and survives
    // active.delete(). Preserve any accumulated failures; initialize only a
    // lane that has never had a startup or runtime failure.
    const restartCount = this.restartCounts.get(chatId) ?? 0;
    if (!existing && this.restartCounts.get(chatId) === undefined) {
      this.restartCounts.set(chatId, 0);
    }

    // Startup generation guard: if a destroySession (/clean) for this chat ran
    // while this startup was in flight, the generation has advanced. Abort
    // WITHOUT persisting so an older startup cannot undo a clean. Reap only the
    // newly spawned child; leave shared per-chat outbox/media alone (a newer
    // post-clean startup may already own them) and do NOT count this as a crash —
    // it is a superseded startup, not a failure.
    if (isStartupSuperseded()) {
      await abortSupersededStartup(child);
    }

    // Clean and recreate the outbox directory ONLY after the generation guard
    // passes, immediately before creating the ActiveSession that owns it. This
    // is destructive (it wipes the per-chat outbox), so a superseded older
    // startup must never reach it — otherwise it could blow away an outbox a
    // newer post-clean startup already owns.
    try {
      prepareOutboxDir(outboxPath);
    } catch (err) {
      await this.terminateStartupChild(child);
      throw err;
    }

    const session: ActiveSession = {
      child,
      sessionId: prepared.binding.sessionId,
      sessionFile: prepared.binding.sessionFile,
      workspaceRealpath: prepared.binding.workspaceRealpath,
      pendingRecoveryNotice: prepared.state.pendingRecoveryNotice,
      workerRollback: prepared.state.workerRollback,
      agentId,
      provider: "pi",
      model: normalizedSessionModel(agent),
      thinking: agent.thinking,
      effortOverride: prepared.state.effortOverride,
      effortReadOnly: runtimeEnvOptions.sessionEffort.readOnly,
      queue: new PQueue({ concurrency: 1 }),
      idleTimer: null,
      idleTimeoutMs: freshConfig.sessionDefaults.idleTimeoutMs,
      lastActivity: Date.now(),
      processingStartedAt: null,
      lastSuccessAt: null,
      restartCount,
      outboxPath,
      pendingSteers: new Map(),
    };

    this.active.set(chatId, session);
    sessionsActive.inc();

    // Republish only the exact pre-spawn snapshot after identity equality. The
    // compare-and-set prevents a concurrent /clean from being resurrected.
    const confirmedState = this.toSessionState(chatId, session) as BoundSessionState;
    let activationConfirmed: boolean;
    try {
      activationConfirmed = this.store.compareAndSetSession(chatId, prepared.state, confirmedState);
    } catch (err) {
      if (this.active.get(chatId) === session) {
        this.active.delete(chatId);
        sessionsActive.dec();
      }
      await this.terminateStartupChild(child);
      throw err;
    }
    if (!activationConfirmed) {
      if (this.active.get(chatId) === session) {
        this.active.delete(chatId);
        sessionsActive.dec();
      }
      await this.terminateStartupChild(child);
      if (isStartupSuperseded()) {
        await abortSupersededStartup();
      }
      throw new Error(`Session binding changed before activation for chat ${chatId}`);
    }

    // Set up crash recovery
    this.setupCrashRecovery(chatId, child);

    // Start idle timer
    this.resetIdleTimer(chatId);

    return session;
  }

  /**
   * Send a message to a session, creating it if needed.
   * Returns an async generator of parsed stream lines.
   * Messages are queued per-session (concurrency=1).
   */
  async *sendSessionMessage(
    chatId: string,
    agentId: string,
    text: string,
    options?: { internal?: boolean; expectedSession?: ActiveSession; expires?: number; consumed?: () => void; outputDone?: Promise<void>; imagePaths?: string[]; beforeDispatch?: (workspaceRealpath: string | undefined) => void; dispatchSignal?: AbortSignal },
  ): AsyncGenerator<StreamLine> {
    if (this.isWorkerLane(chatId, agentId)) {
      if (options?.internal || options?.expectedSession || options?.beforeDispatch || options?.dispatchSignal) {
        throw new AgentRuntimeError("unsupported_route", "Internal delivery is unavailable for worker-routed sessions.");
      }
      if (options?.imagePaths?.length) throw new AgentRuntimeError("unsupported_media", WORKER_MEDIA_UNSUPPORTED);
      yield* this.sendWorkerMessage(chatId, agentId, text);
      return;
    }
    const dispatchSignal = options?.dispatchSignal;
    dispatchSignal?.throwIfAborted();
    const session = options?.expectedSession ?? await this.getOrCreateSession(chatId, agentId);
    dispatchSignal?.throwIfAborted();

    // Async channel: queue task pushes lines, generator yields them in real-time
    const buffer: StreamLine[] = [];
    let notify: (() => void) | null = null;
    let done = false;
    let taskError: Error | null = null;

    const push = (line: StreamLine) => {
      buffer.push(line);
      if (notify) {
        notify();
        notify = null;
      }
    };

    const finish = (err?: Error) => {
      if (err) taskError = err;
      done = true;
      if (notify) {
        notify();
        notify = null;
      }
    };

    // Cancel a queued dispatch without releasing PQueue ownership of a turn
    // that has already started. This link is removed before the prompt write.
    const admission = dispatchSignal && new AbortController();
    const cancelDispatch = () => admission?.abort(dispatchSignal?.reason);
    dispatchSignal?.addEventListener("abort", cancelDispatch, { once: true });
    // Start the queue task — do NOT await, so we can yield concurrently
    const taskPromise = session.queue.add(async () => {
      dispatchSignal?.removeEventListener("abort", cancelDispatch);
      try { dispatchSignal?.throwIfAborted(); }
      catch (error) {
        finish(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      let activityTimer: ReturnType<typeof setTimeout> | null = null;
      let probeTimer: ReturnType<typeof setTimeout> | null = null;
      let responseLivenessProbeId: string | null = null;
      let killEscalationTimer: ReturnType<typeof setTimeout> | null = null;
      const clearProbe = () => {
        if (probeTimer) { clearTimeout(probeTimer); probeTimer = null; }
        responseLivenessProbeId = null;
      };
      const clearActivityTimers = () => {
        if (activityTimer) { clearTimeout(activityTimer); activityTimer = null; }
        clearProbe();
        // Only cancel the SIGKILL escalation if the child has already exited;
        // if SIGTERM was sent and the child is still alive, let escalation
        // complete to avoid orphaning the process.
        if (killEscalationTimer && hasExited(session.child)) {
          clearTimeout(killEscalationTimer); killEscalationTimer = null;
        }
      };
      const terminateUnresponsiveChild = () => {
        clearProbe();
        if (hasExited(session.child)) return;
        log.error("session-manager", `Response liveness probe failed for chat ${chatId} — killing subprocess`);
        if (!session.child.killed) {
          session.child.kill("SIGTERM");
        }
        // Escalate to SIGKILL if SIGTERM doesn't terminate within 5s.
        if (!killEscalationTimer) {
          killEscalationTimer = setTimeout(() => {
            if (!hasExited(session.child)) {
              log.error("session-manager", `Subprocess ignored SIGTERM for chat ${chatId} — sending SIGKILL`);
              session.child.kill("SIGKILL");
            }
          }, 5000);
        }
      };
      const resetActivityTimer = () => {
        // Only reset the activity timer; never cancel a pending SIGKILL escalation.
        // Once we've decided to kill the process, the escalation must complete.
        if (activityTimer) { clearTimeout(activityTimer); activityTimer = null; }
        activityTimer = setTimeout(() => {
          activityTimer = null;
          if (hasExited(session.child) || responseLivenessProbeId) return;
          const probeId = `minime-response-liveness-${randomUUID()}`;
          responseLivenessProbeId = probeId;
          probeTimer = setTimeout(() => {
            if (responseLivenessProbeId === probeId) {
              terminateUnresponsiveChild();
            }
          }, RESPONSE_LIVENESS_PROBE_TIMEOUT_MS);
          try {
            sendPiGetState(session.child, probeId, () => {
              if (responseLivenessProbeId === probeId) {
                terminateUnresponsiveChild();
              }
            });
          } catch {
            if (responseLivenessProbeId === probeId) {
              terminateUnresponsiveChild();
            }
          }
        }, RESPONSE_ACTIVITY_TIMEOUT_MS);
      };
      let internalConsumed = false;
      let internalSettled = false;
      let submittedPromptId: string | undefined;
      let promptRejected = false;
      const observeResponseActivity = (event: PiRpcEvent) => {
        this.observeEffortEvent(chatId, session, event);
        if (event.type === "agent_settled") internalSettled = true;
        const incoming = event.message as { role?: unknown; content?: unknown } | undefined;
        if (options?.internal && event.type === "message_start" && incoming?.role === "user") {
          const content = incoming.content;
          const rendered = typeof content === "string" ? content : Array.isArray(content)
            ? content.map(block => typeof block?.text === "string" ? block.text : "").join("") : "";
          if (!internalConsumed && rendered.includes(text.split("\n", 1)[0])) {
            internalConsumed = true;
            options.consumed?.();
          }
        }
        if (event.type === "response" && event.command === "prompt" && event.id === submittedPromptId && event.success === false) promptRejected = true;
        if (event.type === "response" && event.command === "get_state") {
          if (!responseLivenessProbeId || event.id !== responseLivenessProbeId) return;
          clearProbe();
          if (event.success === true && event.data?.isStreaming === true) {
            resetActivityTimer();
          } else {
            terminateUnresponsiveChild();
          }
          return;
        }
        // A genuine event from the shared stream proves the child is alive even
        // when Pi filters it from user-facing output.
        clearProbe();
        resetActivityTimer();
      };
      let savedOutbox: string | undefined;
      let ownsInternalOutbox = false;
      let releaseInternalCleanup: (() => void) | undefined;
      let releaseTurnReader: (() => void) | undefined;
      let promptSent = false;
      try {
        if (session.outputIsolationFailed) throw new Error("Outbox isolation failed; reconnect the session before delivery");
        if (options?.internal) {
          if (this.active.get(chatId) !== session) throw new CollaborationDeliveryError("rejected", "exact target reset or closed");
          if (hasExited(session.child) || session.child.killed) throw new CollaborationDeliveryError("disconnected", "target process disconnected");
          if (Date.now() >= (options.expires ?? Infinity)) throw new CollaborationDeliveryError("expired", "delivery expired before consumption");
          if (this.hasHumanWork(chatId)) throw new HumanInputPendingError();
          session.internalTurn = true;
          session.internalCleanup = new Promise(resolve => { releaseInternalCleanup = resolve; });
          // Same owner, idle queue, same stdout reader boundary. Reject a child
          // whose Pi context changed without an owner-mediated reopen.
          await this.assertPiStartupIdentity(session.child, {
            sessionId: session.sessionId, sessionFile: session.sessionFile!,
          });
          if (this.active.get(chatId) !== session) throw new CollaborationDeliveryError("rejected", "exact target reset or closed");
          if (this.hasHumanWork(chatId)) throw new HumanInputPendingError();
          if (Date.now() >= (options.expires ?? Infinity)) throw new CollaborationDeliveryError("expired", "delivery expired before consumption");
          ownsInternalOutbox = true;
          removeOutboxDirIfPresent(`${session.outboxPath}.internal`);
          ensurePrivateDir(`${session.outboxPath}.internal`);
          const backup = `${session.outboxPath}.human`;
          renameSync(session.outboxPath, backup);
          savedOutbox = backup;
          mkdirSync(session.outboxPath, { mode: 0o700 });
        }
        // Always deliver Pi prompts with streamingBehavior:"followUp" (Defect
        // B). Pi ignores the field when the agent is idle (the prompt runs as
        // a fresh turn) and honors it when the agent is still mid-turn — the
        // bot's MessageQueue.busy / processingStartedAt tracking can desync
        // from the child's real lifecycle, and a bare prompt sent into that
        // window would be rejected with "already processing" and the message
        // lost. followUp queues it behind the live turn instead.
        session.lastActivity = Date.now();
        session.turnReaderDone = new Promise(resolve => { releaseTurnReader = resolve; });
        session.processingStartedAt = Date.now();
        this.resetIdleTimer(chatId);
        // An internal persistence failure must happen before Pi receives input.
        if (options?.internal) this.store.setSession(chatId, this.toSessionState(chatId, session));
        if (options?.beforeDispatch) {
          if (this.active.get(chatId) !== session || session.agentId !== agentId) throw new Error("Document dispatch session changed");
          options.beforeDispatch(session.workspaceRealpath);
        }
        promptSent = true; // A failed write may still have dispatched input.
        const promptId = sendPiPrompt(session.child, text, "followUp", options?.imagePaths);
        submittedPromptId = promptId;
        if (!options?.internal) this.store.setSession(chatId, this.toSessionState(chatId, session));

        // Read response lines through agent_settled, when readPiStream emits the
        // accepted prompt's single terminal result.
        resetActivityTimer();
        let gotResult = false;
        // Pi turns carry no duration_ms in their result, so measure wall-clock
        // from the prompt send for the Pi-specific
        // histogram. processingStartedAt is reset to null after the loop, so
        // capture it now while it is still set.
        const turnStartedAt = session.processingStartedAt ?? Date.now();
        const stream = readPiStream(
          session.child,
          observeResponseActivity,
          promptId,
          (result) => this.observeAcknowledgedSteerResult(session, result),
        );
        for await (const line of stream) {
          if (line.type === "result") {
            // `agent_settled` is an existing ownership boundary. Any steer that
            // was not acknowledged before this result remains bot-owned and
            // must be eligible for the normal follow-up path.
            this.settlePendingSteers(session);
          }
          push(line);
          // Pi auto-retry telemetry: increment once per retry on auto_retry_start
          // (auto_retry_end signals recovery — counting it too would double-count).
          if (
            line.type === "assistant" &&
            line.subtype === "rate_limit_event" &&
            line.pi_event_type === "auto_retry_start"
          ) {
            const errorMessage = typeof line.error_message === "string" ? line.error_message : undefined;
            recordPiRetry(session.agentId, errorMessage);
          }
          if (line.type === "result") {
            gotResult = true;
            session.lastActivity = Date.now();
            if (line.is_error !== true) {
              session.lastSuccessAt = Date.now();
              // Reset crash backoff only after a successful response.
              this.restartCounts.set(chatId, 0);
            }
            recordResultMetrics(session.agentId, line);
            recordPiTurnDuration(session.agentId, (Date.now() - turnStartedAt) / 1000);
            break;
          }
        }
        clearActivityTimers();
        session.processingStartedAt = null;
        if (!gotResult) {
          this.settlePendingSteers(session);
          finish(options?.internal
            ? new CollaborationDeliveryError("unknown", "Pi stream ended before settlement; do not replay")
            : new Error("Pi stream ended without an agent_settled result"));
          return;
        }
        if (options?.internal && !internalConsumed) {
          throw new CollaborationDeliveryError(promptRejected ? "rejected" : "unknown", promptRejected ? "Pi rejected internal input" : "Pi settled without confirming internal consumption; do not replay");
        }
        finish();
      } catch (err) {
        clearActivityTimers();
        session.processingStartedAt = null;
        this.settlePendingSteers(session);
        finish(options?.internal && !(err instanceof HumanInputPendingError) && !(err instanceof CollaborationDeliveryError)
          ? new CollaborationDeliveryError(promptSent ? "unknown" : "rejected", promptSent ? "Pi delivery outcome lost; do not replay" : "exact target or output isolation unavailable")
          : err instanceof Error ? err : new Error(String(err)));
      } finally {
        releaseTurnReader?.();
        try {
          if (options?.internal && promptSent && !internalSettled) {
            // A failed reader cannot leave private events buffered for the next
            // human reader. Keep isolation until this child has stopped.
            session.outputIsolationFailed = true;
            await this.waitForSessionChildExit(session, chatId);
            if (!hasExited(session.child)) throw new Error("Internal child has not exited");
          }
          if (ownsInternalOutbox) removeOutboxDirIfPresent(`${session.outboxPath}.internal`);
          if (savedOutbox) {
            // Internal outbox files are ephemeral, just like normal delivered
            // outbox files. Discard them before returning the human directory.
            removeOutboxDirIfPresent(session.outboxPath);
            if (this.active.get(chatId) === session) renameSync(savedOutbox, session.outboxPath);
            else removeOutboxDirIfPresent(savedOutbox, true);
          }
        } catch {
          // No later human relay may scan a directory whose ownership is unclear.
          session.outputIsolationFailed = true;
          finish(new Error("Outbox isolation cleanup failed; reconnect the session"));
        } finally {
          session.internalTurn = false;
          releaseInternalCleanup?.();
          session.internalCleanup = undefined;
        }
        if (options?.outputDone) await options.outputDone;
        session.turnReaderDone = undefined;
        await session.effortControlDone;
        // A busy idle deadline is ignored below. Once this queue task reaches
        // its terminal boundary, start a fresh full idle window only if this
        // is still the chat's active incarnation; /clean or /reconnect may
        // already have replaced it.
        if (this.active.get(chatId) === session) {
          this.resetIdleTimer(chatId);
        }
      }
    }, { priority: options?.internal ? -1 : 0, signal: admission?.signal });
    if (dispatchSignal) void taskPromise.catch(error => {
      dispatchSignal.removeEventListener("abort", cancelDispatch);
      finish(error instanceof Error ? error : new Error(String(error)));
    });

    // Yield lines as they arrive from the queue task
    try {
      while (true) {
        while (buffer.length > 0) {
          yield buffer.shift()!;
        }
        if (done) break;
        await new Promise<void>((r) => { notify = r; });
      }
      if (taskError) throw taskError;
    } finally {
      // Ensure queue bookkeeping completes even if consumer stops early
      if (!options?.outputDone) await taskPromise;
    }
  }

  private async *sendWorkerMessage(chatId: string, agentId: string, text: string): AsyncGenerator<StreamLine> {
    if (!this.acceptingSessionWork) throw new AgentRuntimeError("shutting_down", "Session manager is shutting down.");
    const route = this.workerRoutes.get(agentId);
    const stored = this.store.getSession(chatId);
    if (stored && (stored.bindingState !== "worker" || stored.agentId !== agentId)) {
      throw new AgentRuntimeError("binding_conflict", "This chat has an existing session binding. An exact local binding requires explicit adoption.");
    }
    if (!route) throw new AgentRuntimeError("route_missing", "This chat requires its configured worker route.");
    if (stored?.adoption && workerRouteDigest(route) !== stored.adoption.routeDigest) {
      throw new AgentRuntimeError("route_changed", "This adopted session requires its original worker route.");
    }
    if (this.workerTurns.has(chatId) || this.active.has(chatId) || this.sessionStartups.has(chatId)
      || this.sessionTeardowns.has(chatId)) {
      throw new AgentRuntimeError("busy", "This session is already processing or changing state.");
    }
    if (!text.trim()) throw new AgentRuntimeError("invalid_request", "The worker requires a nonempty text message.");

    const turn: { client?: AgentRuntimeClient } = {};
    this.workerTurns.set(chatId, turn);
    const laneId = workerChatLaneId(chatId);
    try {
      let client: AgentRuntimeClient;
      let opened: AgentLaneState;
      try {
        client = turn.client = await AgentRuntimeClient.connect(route.socketPath, undefined, route);
        if (!this.acceptingSessionWork) throw new AgentRuntimeError("shutting_down", "Session manager is shutting down.");
        opened = await client.open(laneId, stored?.sessionId, agentId);
      } catch (error) {
        const code = error instanceof AgentRuntimeError ? error.code : "connection_failed";
        throw new AgentRuntimeError(code, `The worker session could not be opened (${code}). This message was not submitted.`);
      }
      const handle = opened.handle;
      if (opened.phase !== "ready" || handle.agentId !== agentId || handle.laneId !== laneId
        || (stored && (handle.sessionId !== stored.sessionId || opened.adoptionDigest !== stored.adoption?.digest))) {
        throw new AgentRuntimeError("binding_conflict", "The worker did not open the expected session. This message was not submitted.");
      }
      if (!stored && !this.store.compareAndSetSession(chatId, undefined, {
        bindingState: "worker", agentId, chatId, sessionId: handle.sessionId, lastActivity: Date.now(),
      })) {
        throw new AgentRuntimeError("binding_conflict", "The session binding changed before the message could be submitted.");
      }
      if (opened.request && opened.request.outcome !== "settled") {
        await client.close(handle);
        throw new AgentRuntimeError("prior_interruption", "A previous worker turn was interrupted. The worker session requires operator inspection before more messages can run.");
      }
      // Fence a queued turn against a rollback that committed before this
      // connection acquired the worker lane. Keep the lane owned through submission.
      if (stored?.adoption && !this.store.compareAndSetSession(chatId, stored, { ...stored, lastActivity: Date.now() })) {
        try { await client.close(handle); } catch { /* Disconnect still releases the owned lane. */ }
        throw new AgentRuntimeError("binding_conflict", "The selected binding changed before this message was submitted.");
      }

      const lines: StreamLine[] = [];
      let wake: (() => void) | undefined;
      let terminal: StreamLine | undefined;
      let outcome: { state?: AgentLaneState; error?: unknown } | undefined;
      const requestId = randomUUID();
      const prompt = client.prompt(handle, requestId, text, line => {
        // The relay stops at result. Hold it until the worker confirms settlement.
        if (line.type === "result") terminal = line;
        else lines.push(line);
        wake?.();
      });
      const finish = (result: NonNullable<typeof outcome>) => {
        outcome = result;
        wake?.();
      };
      void prompt.completed.then(state => finish({ state }), error => finish({ error }));
      while (!outcome || lines.length) {
        if (lines.length) yield lines.shift()!;
        else await new Promise<void>(resolve => { wake = resolve; });
      }
      if (outcome.error instanceof AgentRuntimeError && outcome.error.code === "busy") {
        throw new AgentRuntimeError("busy", "The worker was busy and rejected this message before processing.");
      }
      if (outcome.state?.request?.outcome === "interrupted") {
        throw new AgentRuntimeError("uncertain_outcome", "The worker reported an interrupted turn. The message may have been partially processed. Operator inspection is required before continuing.");
      }
      if (outcome.state?.request?.requestId !== requestId || outcome.state.request.outcome !== "settled" || !terminal) {
        throw new AgentRuntimeUncertainError();
      }
      try {
        await client.close(handle);
      } catch {
        throw new AgentRuntimeError("cleanup_unconfirmed", "The worker completed this turn, but cleanup could not be confirmed. The message was already processed.");
      }
      yield terminal;
    } finally {
      turn.client?.disconnect();
      this.workerTurns.delete(chatId);
    }
  }

  /**
   * Attempt first-party Pi steering for an active turn. The returned promise is
   * true only after the existing stdout reader observes the exact correlated
   * consumption event from the child lifecycle gate. `onEnqueued` observes the
   * earlier atomic enqueue acceptance without transferring bot ownership.
   * Every other terminal resolution preserves bot ownership.
   */
  steerSessionMessage(
    chatId: string,
    agentId: string,
    text: string,
    onEnqueued?: () => void,
    imagePaths?: string[],
  ): Promise<boolean> {
    if (this.isWorkerLane(chatId, agentId)) return Promise.resolve(false);
    const session = this.active.get(chatId);
    if (
      session?.internalTurn ||
      !session ||
      session.agentId !== agentId ||
      session.processingStartedAt === null ||
      process.env[PI_EXTENSIONS_DISABLED_ENV] === "1" ||
      hasExited(session.child) ||
      session.child.killed ||
      !session.child.stdout ||
      session.child.stdout.destroyed
    ) {
      return Promise.resolve(false);
    }

    const id = `minime-steer-${randomUUID()}`;
    return new Promise<boolean>((resolveSteer) => {
      session.pendingSteers.set(id, {
        resolve: resolveSteer,
        onEnqueued,
        enqueued: false,
      });
      try {
        sendPiAcknowledgedSteer(session.child, text, id, (error) => {
          log.warn(
            "session-manager",
            `Pi steer write failed for chat ${chatId}: ${error.message}`,
          );
          this.settlePendingSteer(session, id, false);
        }, imagePaths);
      } catch (err) {
        log.warn(
          "session-manager",
          `Pi steer write failed for chat ${chatId}: ${(err as Error).message}`,
        );
        this.settlePendingSteer(session, id, false);
      }
    });
  }

  private observeAcknowledgedSteerResult(
    session: ActiveSession,
    result: PiAcknowledgedSteerResult,
  ): void {
    if (result.status === "enqueued") {
      const pending = session.pendingSteers.get(result.id);
      if (!pending || pending.enqueued) return;
      pending.enqueued = true;
      try {
        pending.onEnqueued?.();
      } catch {
        log.warn("session-manager", "Pi steer enqueue callback failed");
      }
      return;
    }
    this.settlePendingSteer(session, result.id, result.status === "consumed");
  }

  private settlePendingSteer(
    session: ActiveSession,
    id: string,
    acknowledged: boolean,
  ): void {
    const pending = session.pendingSteers.get(id);
    if (!pending) return;
    session.pendingSteers.delete(id);
    pending.resolve(acknowledged);
  }

  private settlePendingSteers(session: ActiveSession): void {
    if (!session.pendingSteers) return;
    for (const id of [...session.pendingSteers.keys()]) {
      this.settlePendingSteer(session, id, false);
    }
  }

  /** Plain-text, current-lane control. Native Pi remains the capability authority. */
  async sessionEffort(chatId: string, agentId: string, value?: string, expected?: ActiveSession): Promise<string> {
    const action = parseEffortAction(value);
    if (!action) throw new EffortControlError(EFFORT_USAGE);
    const generation = this.sessionGenerations.get(chatId) ?? 0;
    const generationMatches = () => (this.sessionGenerations.get(chatId) ?? 0) === generation;
    const previous = this.effortOperations.get(chatId) ?? Promise.resolve();
    const operation = previous.catch(() => {}).then(async () => {
      if (!this.acceptingSessionWork || !generationMatches()) throw new EffortControlError("Session changed; retry /effort.");
      if (process.env[PI_EXTENSIONS_DISABLED_ENV] === "1") throw new EffortControlError("Session effort extension is disabled.");
      const lane = /^(-?\d+)(?::(\d+))?$/.exec(chatId);
      if (!lane) throw new EffortControlError("Effort controls require a Telegram conversation.");
      const telegramChatId = Number(lane[1]);
      const assertControlBinding = () => {
        const binding = this.effortBinding(chatId);
        if (binding?.agentId !== agentId) throw new EffortControlError("Telegram thread binding changed.");
        if (action.kind === "default" && (binding.kind !== "dm" || telegramChatId <= 0)) throw new EffortControlError(EFFORT_DEFAULT_PERMISSION);
        if (this.isWorkerLane(chatId, agentId)) throw new EffortControlError("Effort controls are unavailable for worker-routed sessions.");
      };
      assertControlBinding();
      const config = (telegramChatId < 0 ? this.telegramBindingReload?.loadGroupConfig() : undefined) ?? this.loadControlConfig();
      const agent = config.agents[agentId];
      if (!agent) throw new EffortControlError("Current agent is unavailable.");
      const configuredModel = normalizedSessionModel(agent);
      this.assertUnchangedWorkerRoute(chatId, agentId, config);
      const release = this.holdHumanInput(chatId);
      try {
        const current = this.active.get(chatId);
        if (expected && (current !== expected || expected.internalTurn)) throw new EffortControlError(EFFORT_CURRENT_CONVERSATION);
        const live = current && !hasExited(current.child) && !current.child.killed && !current.child.stdout?.destroyed ? current : undefined;
        const sameModel = live?.agentId === agentId && live.model === configuredModel;
        if (live && !sameModel && (live.processingStartedAt !== null || live.queue.pending || live.queue.size)) {
          const change = live.agentId === agentId && live.model !== configuredModel ? "Configured model" : "Thread binding";
          throw new EffortControlError(`${change} changed; wait for the current answer before retrying /effort.`);
        }
        const reuse = sameModel && !live.effortReadOnly;
        if (expected && !reuse) throw new EffortControlError(EFFORT_CURRENT_CONVERSATION);
        const session = reuse ? live : await this.admitSession(chatId, agentId, undefined, true, config);
        if (!generationMatches()) throw new EffortControlError("Session changed; retry /effort.");
        if (session.model !== configuredModel) throw new EffortControlError("Configured model changed; retry /effort.");
        if (session.effortReadOnly) throw new EffortControlError("Telegram thread binding changed; retry /effort.");
        const apply = async (ownsReader: boolean): Promise<string> => {
          const readerReleased = ownsReader ? Promise.resolve() : session.turnReaderDone;
          const saveOverride = action.kind === "override" || action.kind === "inherit";
          let applied = false;
          let releaseControl!: () => void;
          session.effortControlDone = new Promise(resolve => { releaseControl = resolve; });
          try {
            if (this.active.get(chatId) !== session || !generationMatches()) throw new EffortControlError("Current session changed.");
            assertControlBinding();
            const result = await this.requestEffort(chatId, session, action, agent, readerReleased);
            if (result.error) throw new EffortControlError(result.error);
            applied = true;
            if (this.active.get(chatId) !== session || !generationMatches()) throw new EffortControlError("Current session changed.");
            const status = formatEffortStatus(result);
            if (saveOverride) {
              const stored = this.store.getSession(chatId);
              if (stored?.bindingState !== "bound" || stored.sessionId !== session.sessionId || stored.sessionFile !== session.sessionFile) throw new EffortControlError("Session binding changed; effort was not saved.");
              const override = action.kind === "inherit" ? undefined : result.effective;
              const { effortOverride: _previous, ...snapshot } = this.toSessionState(chatId, session);
              const replacement = { ...snapshot, ...(override === undefined ? {} : { effortOverride: override }) };
              if (!this.store.compareAndSetSession(chatId, stored, replacement)) throw new EffortControlError("Session binding changed; effort was not saved.");
              session.effortOverride = override;
              applied = false;
            }
            this.touchActivity(chatId);
            if (action.kind === "default") return `The agent's default for this model is now ${action.level}. Conversations that inherit it will use it from their next message. ${status}`;
            if (action.kind === "status") return status;
            return `${status} This applies from the next model request.`;
          } catch (error) {
            // Pi may have applied the change before a save fails or its reply times out.
            if (saveOverride && (applied || error instanceof EffortConfirmationTimeout)
              && this.active.get(chatId) === session && generationMatches() && !hasExited(session.child)) {
              const restored = await this.requestEffort(chatId, session, { kind: "restore", level: session.effortOverride }, agent, readerReleased);
              if (restored.error) throw new EffortControlError(`Effort was not saved and restoring the previous value failed. Effective effort is ${restored.effective}.`);
            }
            throw error;
          } finally { releaseControl(); }
        };
        // A turn holds the queue through delivery, but releases stdout earlier.
        // Controls can use that boundary without waiting for final delivery.
        if (!session.internalTurn && (session.processingStartedAt !== null || session.turnReaderDone)) return await apply(false);
        // Run a waiting control before queued human prompts. A tool in the
        // next prompt can itself be waiting on this lane's control operation.
        return await session.queue.add(() => apply(true), { priority: 1 }) as string;
      } finally { release(); }
    });
    this.effortOperations.set(chatId, operation);
    try { return await operation; }
    catch (error) {
      if ((error instanceof AgentRuntimeError && error.code === "route_changed")
        || (error instanceof CollaborationDeliveryError && error.message === SESSION_SLOTS_BUSY)) {
        throw new EffortControlError(error.message);
      }
      throw error;
    }
    finally { if (this.effortOperations.get(chatId) === operation) this.effortOperations.delete(chatId); }
  }

  private observeEffortEvent(chatId: string, session: ActiveSession, event: PiRpcEvent): void {
    if (event.type !== "extension_ui_request" || event.method !== "notify" || event.notifyType !== "info") return;
    const notice = parseEffortNotice(event.message);
    if (!notice) return;
    if (notice.kind === "result") {
      const waiter = this.effortWaiters.get(notice.id);
      if (waiter?.session === session) waiter.resolve(notice);
    } else if (this.active.get(chatId) === session) {
      // The tool has no target parameter. Its owning reader supplies the lane;
      // return success only after the exact binding has durably accepted it.
      const response = session.internalTurn
        ? Promise.resolve({ text: formatEffortError(new EffortControlError(EFFORT_CURRENT_CONVERSATION)), ok: false })
        : this.sessionEffort(chatId, session.agentId, notice.value, session).then(
          text => ({ text, ok: true }),
          error => ({ text: formatEffortError(error), ok: false }),
        );
      void response.then(result => {
        if (this.active.get(chatId) === session && !hasExited(session.child)) {
          sendPiPrompt(session.child, effortInvocation(SESSION_EFFORT_ACK_COMMAND, { id: notice.id, ...result }), "followUp");
        }
      }).catch(() => {});
    }
  }

  private async requestEffort(chatId: string, session: ActiveSession, action: EffortRequestAction, agent: AgentConfig, readerReleased?: Promise<void>): Promise<EffortResult> {
    const id = randomUUID();
    const stdout = session.child.stdout;
    if (!stdout) throw new Error("Pi stdout is unavailable.");
    const splitter = new NewlineOnlyJsonlSplitter();
    const onData = (chunk: Buffer) => {
      for (const record of splitter.push(chunk)) {
        try {
          this.observeEffortEvent(chatId, session, JSON.parse(record) as PiRpcEvent);
          handlePiExtensionUiRecord(session.child, record);
        } catch { /* Ignore non-JSON output. */ }
      }
    };
    let reading = false;
    const startReading = () => { reading = true; stdout.on("data", onData); stdout.resume(); };
    const stopReading = () => { if (reading) { stdout.removeListener("data", onData); stdout.pause(); reading = false; } };
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onExit: () => void = () => {};
    try {
      const response = new Promise<EffortResult>((resolve, reject) => {
        this.effortWaiters.set(id, { session, resolve });
        timer = setTimeout(() => reject(new EffortConfirmationTimeout("Pi did not confirm effort; check /effort before retrying.")), this.startupTimeoutMs);
        onExit = () => reject(new EffortControlError("Pi exited before confirming effort."));
        session.child.once("exit", onExit);
        try { sendPiPrompt(session.child, effortInvocation(SESSION_EFFORT_COMMAND, { id, action, inherited: agent.thinking, model: normalizedSessionModel(agent) }), "followUp"); }
        catch (error) { reject(error); }
      });
      // Settlement releases the turn reader before final transport delivery.
      void readerReleased?.then(() => {
        if (!this.effortWaiters.has(id) || this.active.get(chatId) !== session) return;
        startReading();
      }).catch(() => {});
      return await response;
    } finally {
      clearTimeout(timer);
      session.child.removeListener("exit", onExit);
      this.effortWaiters.delete(id);
      stopReading();
    }
  }

  /**
   * Extend the idle window for an active session without creating one.
   * Called by message handlers while staging incoming payloads (e.g. media
   * downloads) so the idle timer cannot fire mid-download and wipe the
   * session media dir before the queued message is consumed.
   */
  touchActivity(chatId: string): void {
    const session = this.active.get(chatId);
    if (!session) return;
    session.lastActivity = Date.now();
    this.resetIdleTimer(chatId);
  }

  /** Reset the idle timer for a session. After an idle timeout, session is closed. */
  resetIdleTimer(chatId: string): void {
    const session = this.active.get(chatId);
    if (!session) return;

    if (session.idleTimer) {
      clearTimeout(session.idleTimer);
    }

    session.idleTimer = setTimeout(() => {
      session.idleTimer = null;
      if (
        this.active.get(chatId) !== session ||
        this.humanInputs.has(chatId) ||
        session.processingStartedAt !== null ||
        session.queue.pending > 0 ||
        session.queue.size > 0
      ) {
        return;
      }
      this.closeSession(chatId).catch(() => {});
    }, session.idleTimeoutMs);
  }

  /** Close a session: persist state, SIGTERM child, clean up. */
  async closeSession(
    chatId: string,
    {
      persist = true,
      mediaCleanup = "all",
    }: { persist?: boolean; mediaCleanup?: "all" | "stale" } = {},
  ): Promise<void> {
    await this.runSessionTeardown(chatId, () => this.closeSessionInternal(chatId, { persist, mediaCleanup }));
  }

  private async closeSessionInternal(
    chatId: string,
    {
      persist = true,
      mediaCleanup = "all",
    }: { persist?: boolean; mediaCleanup?: "all" | "stale" } = {},
  ): Promise<void> {
    // Always clear crash count so /reconnect unblocks circuit-broken chats
    this.restartCounts.delete(chatId);

    const session = this.active.get(chatId);
    if (!session) return;

    // Clear idle timer
    if (session.idleTimer) {
      clearTimeout(session.idleTimer);
      session.idleTimer = null;
    }

    // Persist final state (skipped by destroySession to prevent race)
    if (persist) {
      this.store.setSession(chatId, this.toSessionState(chatId, session));
    }

    // Remove from active first to reject new steering attempts. The current
    // stdout reader still owns existing correlations and must drain any success
    // record buffered before termination; its result/EOF path settles the rest.
    this.active.delete(chatId);
    sessionsActive.dec();

    // Clean before termination so old files are gone immediately, then sweep
    // again after exit for any last writes the dying child made.
    this.cleanupSessionFiles(chatId, session.outboxPath, mediaCleanup);

    // Gracefully terminate (even if SIGTERM was already sent elsewhere)
    await this.waitForSessionChildExit(session, chatId);
    await session.internalCleanup;
    this.cleanupSessionFiles(chatId, session.outboxPath, "stale");
  }

  /**
   * Graceful shutdown: steer a notification into busy Pi sessions, wait for
   * active turns to finish (up to timeoutMs), then log outcomes.
   * Called before closeAll() during SIGTERM/SIGINT handling.
   */
  async gracefulShutdown(timeoutMs: number): Promise<void> {
    const busySessions: { chatId: string; startedAt: number }[] = [];

    const shutdownNotice =
      "[System: Bot is shutting down for restart. Do NOT attempt to restart the bot — the restart is already in progress. Wrap up your current task.]";
    for (const [chatId, session] of this.active) {
      if (session.processingStartedAt !== null) {
        // Deliver the shutdown notice through Pi's live mid-turn channel.
        try {
          if (!hasExited(session.child)) {
            sendPiSteer(session.child, shutdownNotice);
          }
        } catch { /* best-effort */ }
        busySessions.push({ chatId, startedAt: session.processingStartedAt });
      }
    }

    if (busySessions.length === 0) {
      log.info("session-manager", "Graceful shutdown: no busy sessions");
      return;
    }

    log.info("session-manager", `Graceful shutdown: waiting for ${busySessions.length} session(s) (timeout: ${timeoutMs}ms)`);

    // Wait for all busy session queues to go idle, or timeout
    const idlePromises = busySessions.map(({ chatId }) => {
      const session = this.active.get(chatId);
      return session?.queue.onIdle() ?? Promise.resolve();
    });

    await Promise.race([
      Promise.all(idlePromises),
      new Promise<void>(resolve => setTimeout(resolve, timeoutMs)),
    ]);

    // Log each session's outcome
    for (const { chatId, startedAt } of busySessions) {
      const session = this.active.get(chatId);
      const duration = Date.now() - startedAt;
      if (!session || session.processingStartedAt === null) {
        log.info("session-manager", `Shutdown: session ${chatId} finished naturally (${duration}ms)`);
      } else {
        log.warn("session-manager", `Shutdown: session ${chatId} timed out (${duration}ms)`);
      }
    }
  }

  /** Reject new session work and supersede startups that have not published an active session. */
  beginShutdown(): void {
    if (!this.acceptingSessionWork) return;
    this.acceptingSessionWork = false;
    for (const turn of this.workerTurns.values()) turn.client?.disconnect();
    for (const chatId of this.sessionStartups.keys()) {
      this.sessionGenerations.set(chatId, (this.sessionGenerations.get(chatId) ?? 0) + 1);
    }
  }

  /**
   * Destroy a session: close it AND delete stored state.
   * Next message will pre-seed a completely fresh exact-path session.
   *
   * Deletes from store BEFORE closing and skips closeSession's persist
   * to prevent a concurrent getOrCreateSession from reopening the old exact
   * transcript during the child-exit await window.
   */
  async destroySession(chatId: string): Promise<void> {
    this.assertLocalLane(chatId);
    const hadActiveSession = this.active.has(chatId);
    // Bump the startup generation BEFORE deleting store state so any in-flight
    // getOrCreateSession for this chat is superseded and cannot re-persist state.
    this.sessionGenerations.set(chatId, (this.sessionGenerations.get(chatId) ?? 0) + 1);
    this.store.deleteSession(chatId);
    // If there is no active session, clean orphaned media now, before a fresh
    // post-clean startup can own the same per-chat media directory.
    if (!hadActiveSession) {
      try { cleanupSessionMediaDir(chatId); } catch { /* ignore */ }
    }
    await this.closeSession(chatId, { persist: false });
  }

  /** Close all sessions gracefully. For shutdown. */
  async closeAll(): Promise<void> {
    this.beginShutdown();
    while (this.sessionStartups.size > 0) {
      await Promise.allSettled(
        [...this.sessionStartups.values()].map((startup) => startup.promise),
      );
    }
    const chatIds = [...this.active.keys()];
    await Promise.all(chatIds.map((id) => this.closeSession(id)));
  }

  /** Number of active sessions with live processes. */
  getActiveCount(): number {
    return this.active.size;
  }

  /** Get active session for a chatId (for monitoring/status). */
  getActive(chatId: string): ActiveSession | undefined {
    return this.active.get(chatId);
  }

  /** Deliver and acknowledge only the exact durable recovery notice observed. */
  async deliverPendingRecoveryNotice(
    chatId: string,
    platform: Pick<PlatformContext, "sendMessage">,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const stored = this.store.getSession(chatId);
    if (stored?.bindingState !== "bound" || !stored.pendingRecoveryNotice) {
      return false;
    }
    const notice = stored.pendingRecoveryNotice;
    signal?.throwIfAborted();
    await platform.sendMessage(formatSessionRecoveryNotice(notice), undefined, signal);
    signal?.throwIfAborted();
    const acknowledged = this.store.acknowledgeRecoveryNotice(chatId, notice);
    if (acknowledged) {
      const active = this.active.get(chatId);
      if (
        active?.sessionId === notice.replacementSessionId
        && active.pendingRecoveryNotice?.failedSessionId === notice.failedSessionId
        && active.pendingRecoveryNotice.replacementSessionId === notice.replacementSessionId
        && active.pendingRecoveryNotice.reason === notice.reason
      ) {
        active.pendingRecoveryNotice = undefined;
      }
    }
    return acknowledged;
  }

  /** Get subprocess health info for a session (for /status command). */
  getSessionHealth(chatId: string): SessionHealth | undefined {
    const session = this.active.get(chatId);
    if (!session) return undefined;

    const alive = !hasExited(session.child) && !session.child.killed;
    const now = Date.now();

    return {
      pid: session.child.pid ?? null,
      alive,
      agentId: session.agentId,
      sessionId: session.sessionId,
      provider: session.provider,
      model: session.model,
      thinking: session.thinking,
      idleMs: now - session.lastActivity,
      processingMs: session.processingStartedAt ? now - session.processingStartedAt : null,
      lastSuccessAt: session.lastSuccessAt,
      restartCount: this.restartCounts.get(chatId) ?? 0,
    };
  }

  /**
   * Determine if a stored session should be resumed or discarded.
   * Discards and logs if the agentId changed or the stored agent was deleted.
   */
  resolveStoredSession(
    chatId: string,
    agentId: string,
    config?: BotConfig,
  ): { resume: false } | { resume: true; sessionId: string; sessionFile: string } {
    this.assertLocalLane(chatId, agentId);
    const stored = this.store.getSession(chatId);
    if (!stored) {
      return { resume: false };
    }

    if (stored.bindingState !== "bound") {
      return { resume: false };
    }

    const agents = config ? config.agents : this.getFreshConfig().agents;
    const agentDeleted = !(stored.agentId in agents);
    const agentMismatch = stored.agentId !== agentId;

    if (agentMismatch || agentDeleted) {
      const reason = agentDeleted
        ? `agent "${stored.agentId}" no longer exists`
        : `agentId changed from "${stored.agentId}" to "${agentId}"`;
      log.warn("session-manager", `Discarding stale session for chat ${chatId}: ${reason}`);
      this.store.deleteSession(chatId);
      // Purge leftover media belonging to the discarded session so the new
      // agent cannot read the prior agent's files. Files currently tracked
      // as in-flight (the download the active handler just enqueued) are
      // preserved; anything else — including orphans from a crashed prior
      // process — is wiped.
      try { cleanupStaleSessionMedia(chatId); } catch { /* ignore */ }
      return { resume: false };
    }

    const currentAgent = agents[agentId];
    if (currentAgent && stored.provider && stored.model) {
      const currentSignature = sessionRuntimeSignature(currentAgent);
      if (
        stored.provider !== currentSignature.provider ||
        stored.model !== currentSignature.model ||
        stored.thinking !== currentSignature.thinking
      ) {
        log.warn(
          "session-manager",
          `Resuming stored session for chat ${chatId} with updated runtime config: ` +
            `${formatRuntimeSignature(stored as SessionRuntimeSignature)} -> ${formatRuntimeSignature(currentSignature)}`,
        );
      }
    }

    return { resume: true, sessionId: stored.sessionId, sessionFile: stored.sessionFile };
  }

  /** LRU eviction: close the session with oldest lastActivity. */
  private async evictIfNeeded(config: BotConfig, internal = false): Promise<void> {
    const maxConcurrentSessions = config.sessionDefaults.maxConcurrentSessions;
    if (this.active.size < maxConcurrentSessions) return;

    // Internal consultation must never evict a busy human/session owner.
    // Preserve the existing human admission policy.
    let oldest: { chatId: string; lastActivity: number } | null = null;
    for (const [chatId, session] of this.active) {
      if (internal && (session.processingStartedAt !== null || session.queue.pending || session.queue.size || this.hasHumanWork(chatId))) continue;
      if (!oldest || session.lastActivity < oldest.lastActivity) {
        oldest = { chatId, lastActivity: session.lastActivity };
      }
    }

    if (oldest) {
      await this.closeSession(oldest.chatId);
    } else if (internal) {
      throw new CollaborationDeliveryError("rejected", SESSION_SLOTS_BUSY);
    }
  }

  /** Set up crash recovery: when child exits unexpectedly, clean up. */
  private setupCrashRecovery(chatId: string, child: ChildProcess): void {
    child.once("exit", (code, signal) => {
      const session = this.active.get(chatId);
      if (!session || session.child !== child) return;

      // Clear idle timer
      if (session.idleTimer) {
        clearTimeout(session.idleTimer);
      }

      // Remove from active (not from store — session can be resumed) so no new
      // steering starts. The current stdout reader must first drain any success
      // record buffered before this exit event, then settle unresolved entries.
      this.active.delete(chatId);
      sessionsActive.dec();

      // A new owner must not reuse the shared outbox while the old internal
      // reader is still draining EOF and discarding its temporary output.
      const cleanup = session.internalCleanup;
      if (cleanup) void this.runSessionTeardown(chatId, () => cleanup).catch(() => {});

      // Reclaim session-owned media, but preserve bot-owned in-flight files for
      // the ordered fallback that runs after pending steer settlement.
      try { cleanupStaleSessionMedia(chatId); } catch { /* ignore */ }

      if (code !== 0 && signal !== "SIGTERM" && signal !== "SIGKILL") {
        sessionCrashes.inc({ agent_id: session.agentId });
        // Increment crash count for backoff (survives active.delete)
        const count = (this.restartCounts.get(chatId) ?? 0) + 1;
        this.restartCounts.set(chatId, count);
        log.error(
          "session-manager",
          `Session for chat ${chatId} crashed: code=${code} signal=${signal} (crash #${count})`,
        );
      }
    });
  }

  /** Pipe child stderr to a log file. */
  private setupStderrLogging(chatId: string, child: ChildProcess): void {
    if (!child.stderr) return;

    const logDir = this.logDir;
    mkdirSync(logDir, { recursive: true });

    const safeChatId = chatId.replace(/:/g, "_");
    const logPath = `${logDir}/session-${safeChatId}.log`;
    const logStream = createWriteStream(logPath, { flags: "a" });

    logStream.on("error", (err) => {
      log.error("session-manager", `Log write error for chat ${chatId}: ${err.message}`);
    });

    // pipe() auto-ends logStream when stderr emits 'end', which fires after
    // all buffered data has been consumed. Do NOT manually call logStream.end()
    // on the 'exit' event — 'exit' can fire while stderr data is still in
    // kernel buffers, causing data loss (0-byte log files).
    child.stderr.pipe(logStream);
  }
}
