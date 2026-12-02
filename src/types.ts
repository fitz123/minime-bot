import type { InputRichMessageWithoutUpload } from "grammy/types";
import type { QuietIntakeConfig } from "./quiet-intake-config.js";

// Core types for the Minime bot

export type LogLevel = "debug" | "info" | "warn" | "error";

export type PiThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
export type NativeEffortLevel = PiThinkingLevel | "max";

export interface AskAgentConfig {
  enabled: boolean;
  canAsk?: string[];
  deny?: string[];
}

export interface AgentConfig {
  id: string;
  /** Resolved deployment input, injected for every agent; not a per-agent setting. */
  behavioralFoundationRoot?: string;
  /** Resolved agent workspace root used as the Pi session cwd and context source. */
  workspaceCwd: string;
  model: string;
  systemPrompt?: string;
  thinking?: PiThinkingLevel;
  /**
   * Compatibility field for old provider-aware configs.
   * Omit it or set "pi"; "claude" is rejected during config validation.
   */
  provider?: "pi";
  askAgent?: AskAgentConfig;
  workerRuntime?: { socketPath: string; workerUid: number; controllerName: string; scheduledLlm?: boolean; inboundConsultation?: boolean };
  /** Explicit eligibility only; preferences start off and live in control data. */
  codexFast?: { provider: "openai-codex"; model: string };
}

export interface TopicOverride {
  topicId: number;
  agentId?: string;
  requireMention?: boolean;
}

export interface TelegramBinding {
  chatId: number;
  agentId: string;
  kind: "dm" | "group";
  topicId?: number;
  label?: string;
  requireMention?: boolean;
  topics?: TopicOverride[];
  voiceTranscriptEcho?: boolean;
  typingIndicator?: boolean;
}

export interface DiscordChannelOverride {
  channelId: string;
  agentId?: string;
  label?: string;
  requireMention?: boolean;
  typingIndicator?: boolean;
}

export interface DiscordBinding {
  channelId?: string;
  guildId: string;
  agentId: string;
  kind: "dm" | "channel";
  label?: string;
  requireMention?: boolean;
  typingIndicator?: boolean;
  channels?: DiscordChannelOverride[];
}

export interface DiscordConfig {
  token: string;
  bindings: DiscordBinding[];
}

/** Resolved configuration for the opt-in local ordinary-turn trigger input. */
export interface TriggerInputConfig {
  port: number;
  host: "127.0.0.1" | "::1" | "localhost";
  path: string;
  bearer: string;
  chatId: number;
  threadId?: number;
}

export interface CronJob {
  name: string;
  schedule: string;
  type: "llm" | "script";
  prompt?: string;
  command?: string;
  agentId: string;
  deliveryChatId: number;
  deliveryThreadId?: number;
  deliveryMaxAgeMs?: number;
  timeout?: number;
  enabled?: boolean;
  engine?: "pi";
}

export const MAX_SESSION_ID_LENGTH = 256;
export const MAX_SESSION_RECOVERY_REASON_LENGTH = 256;

export type SessionRecoveryReason =
  | "legacy-unresolved"
  | "missing"
  | "unsafe"
  | "unreadable"
  | "invalid"
  | "exact-open-rejected";

export interface PendingSessionRecoveryNotice {
  failedSessionId: string;
  replacementSessionId: string;
  reason: SessionRecoveryReason;
}

interface SessionStateBase {
  chatId: string;
  agentId: string;
  /** Runtime provider used when this session state was last persisted. Optional for legacy stores. */
  provider?: "pi";
  /** Normalized Pi model used when this session state was last persisted. Optional for legacy stores. */
  model?: string;
  /** Pi thinking level used when this session state was last persisted. Optional for legacy stores. */
  thinking?: PiThinkingLevel;
  /** Explicit current-thread override; distinct from the runtime signature. */
  effortOverride?: NativeEffortLevel;
  lastActivity: number;
}

export interface BoundSessionState extends SessionStateBase {
  bindingState: "bound";
  sessionId: string;
  sessionFile: string;
  workspaceRealpath: string;
  pendingRecoveryNotice?: PendingSessionRecoveryNotice;
  /** This lane explicitly returned to the controller after an operator rollback. */
  workerRollback?: true;
  failedSessionId?: never;
  legacyFailure?: never;
}

export type LegacyCutoverFailure =
  | "missing"
  | "ambiguous"
  | "invalid"
  | "unsafe"
  | "agent-unavailable";

export interface UnresolvedLegacySessionState extends SessionStateBase {
  bindingState: "legacy-unresolved";
  failedSessionId: string;
  legacyFailure: LegacyCutoverFailure;
  sessionId?: never;
  sessionFile?: never;
  workspaceRealpath?: never;
  pendingRecoveryNotice?: never;
}

export interface WorkerSessionState extends SessionStateBase {
  bindingState: "worker";
  sessionId: string;
  adoption?: { local: BoundSessionState; digest: string; routeDigest: string };
  sessionFile?: never;
  workspaceRealpath?: never;
  pendingRecoveryNotice?: never;
  failedSessionId?: never;
  legacyFailure?: never;
}

export type SessionState = BoundSessionState | UnresolvedLegacySessionState | WorkerSessionState;

export interface SessionDefaults {
  idleTimeoutMs: number;
  maxConcurrentSessions: number;
  maxMessageAgeMs: number;
  requireMention: boolean;
  maxMediaBytes: number;
}

export interface BotConfig {
  telegramToken?: string;
  behavioralFoundation?: { root: string };
  agents: Record<string, AgentConfig>;
  bindings: TelegramBinding[];
  sessionDefaults: SessionDefaults;
  whisperModelPath: string;
  piExtraExtensions?: string[];
  /** Opt-in same-host collaboration; this bot owns the socket. Restart to change. */
  collaboration?: { socketPath: string };
  /** Opt-in cosmetic presentation for authorized private Telegram topics. Restart to change. */
  privateTopics?: { enabled: boolean; maxNameGraphemes: number };
  /** Primary-only Telegram project intake. Restart to change. */
  quietIntake?: QuietIntakeConfig;
  logLevel?: LogLevel;
  metricsPort?: number;
  metricsHost?: string;
  discord?: DiscordConfig;
  adminChatId?: number;
  defaultDeliveryChatId?: number;
  defaultDeliveryThreadId?: number;
  triggerInput?: TriggerInputConfig;
}

/** Bounded outcome from a cosmetic streaming-draft request. */
export type DraftSendResult =
  | { status: "sent" }
  | { status: "unsupported" }
  | { status: "rate_limited"; retryAfterMs: number }
  | { status: "failed" };

/** Relay-owned final answer metadata; native blocks preserve Telegram literals. */
export interface AgentAnswerOptions {
  purpose: "agent-answer";
  media?: Array<{ id: string; path: string }>;
  nativeBlocks?: InputRichMessageWithoutUpload["blocks"];
  indexText?: string;
}

/** Platform message I/O. Discord ignores optional Telegram answer metadata. */
export interface PlatformContext {
  /** Native Telegram answers consume authoritative Markdown before legacy transforms. */
  readonly richAnswers?: boolean;
  /** Send a new message, returns a platform-specific message ID for later editing. */
  sendMessage(text: string, options?: AgentAnswerOptions, signal?: AbortSignal): Promise<string>;

  /** Delete a previously sent message by its ID. Best-effort — failures are silently ignored by callers. */
  deleteMessage(messageId: string): Promise<void>;

  /** Send a typing/action indicator. */
  sendTyping(): Promise<void>;

  /** Send a cosmetic streaming draft update and report a bounded transport outcome. */
  sendDraft(draftId: number, text: string, signal?: AbortSignal): Promise<DraftSendResult>;

  /** Send a file (image or document). */
  sendFile(filePath: string, isImage: boolean): Promise<void>;

  /** Send an error reply to the user. */
  replyError(text: string, signal?: AbortSignal): Promise<void>;

  /** Maximum message length for this platform. */
  readonly maxMessageLength: number;

  /** Interval between typing indicator resends (ms). */
  readonly typingIntervalMs: number;

  /** Whether to send typing indicators (default true). */
  readonly typingIndicator: boolean;

  /** Pre-stream typing timer set by message queue, cleared by relayStream on handoff. */
  preStreamTypingTimer?: ReturnType<typeof setInterval>;
}

// Pi-normalized stream event types

export interface SystemInit {
  type: "system";
  subtype: "init";
  session_id: string;
  [key: string]: unknown;
}

export interface StreamEvent {
  type: "stream_event";
  event: {
    delta?: {
      type: string;
      text?: string;
    };
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface AssistantMessage {
  type: "assistant";
  subtype?: undefined;
  message: {
    role: "assistant";
    content: Array<{ type: string; text?: string; [key: string]: unknown }>;
  };
  session_id: string;
  [key: string]: unknown;
}

export interface ToolProgress {
  type: "assistant";
  subtype: "tool_progress";
  [key: string]: unknown;
}

export interface ToolUseSummary {
  type: "assistant";
  subtype: "tool_use_summary";
  [key: string]: unknown;
}

export interface ControlRequest {
  type: "assistant";
  subtype: "control_request";
  [key: string]: unknown;
}

export interface RateLimitEvent {
  type: "assistant";
  subtype: "rate_limit_event";
  [key: string]: unknown;
}

export interface ResultMessage {
  type: "result";
  result: string;
  session_id: string;
  cost_usd?: number;
  duration_ms?: number;
  [key: string]: unknown;
}

export type StreamLine =
  | SystemInit
  | StreamEvent
  | AssistantMessage
  | ToolProgress
  | ToolUseSummary
  | ControlRequest
  | RateLimitEvent
  | ResultMessage;
