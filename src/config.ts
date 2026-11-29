import { validateQuietIntake } from "./quiet-intake-config.js";
import { readFileSync, existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { resolve, dirname, isAbsolute, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import type { BotConfig, AgentConfig, AskAgentConfig, TelegramBinding, TopicOverride, SessionDefaults, DiscordBinding, DiscordChannelOverride, DiscordConfig, TriggerInputConfig } from "./types.js";
import { log, parseLogLevel } from "./logger.js";
import { DEFAULT_MAX_MEDIA_BYTES } from "./media-store.js";
import { resolveSecret, sopsExtractExpression, type ExecFileSyncLike } from "./secrets.js";
import { resolveAgentWorkspaceCwd, resolveWorkspaceContract } from "./workspace-contract.js";
import { resolveBinding } from "./telegram-binding.js";
import { DEFAULT_WHISPER_MODEL_PATH } from "./voice-config.js";

const PI_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh"] as const;
const CONFIGURED_SECRET_PLACEHOLDER = "[configured]";
const LEGACY_TELEGRAM_SERVICE_KEY_RE = /^telegramToken[Ss]ervice$/;
const LEGACY_DISCORD_SERVICE_KEY_RE = /^token[Ss]ervice$/;
const ASK_AGENT_WILDCARD = "*";

export type AskAgentPolicyDecision =
  | { allowed: true }
  | { allowed: false; code: "not_enabled" | "denied" | "unsupported_runtime"; reason: string };

function askAgentListMatches(list: readonly string[] | undefined, agentId: string): boolean {
  return list?.includes(ASK_AGENT_WILDCARD) === true || list?.includes(agentId) === true;
}

export function resolveAskAgentPolicy(
  caller: AgentConfig,
  target: AgentConfig,
): AskAgentPolicyDecision {
  if (caller.workerRuntime || (target.workerRuntime && target.workerRuntime.inboundConsultation !== true)) {
    return { allowed: false, code: "unsupported_runtime", reason: "Ask-agent is unavailable for worker-routed agents" };
  }
  if (caller.askAgent?.enabled !== true) {
    return {
      allowed: false,
      code: "not_enabled",
      reason: `Agent "${caller.id}" does not have askAgent enabled`,
    };
  }
  if (target.askAgent?.enabled !== true) {
    return {
      allowed: false,
      code: "not_enabled",
      reason: `Target agent "${target.id}" does not have askAgent enabled`,
    };
  }

  const deny = caller.askAgent.deny ?? [];
  if (askAgentListMatches(deny, target.id)) {
    return {
      allowed: false,
      code: "denied",
      reason: `Agent "${caller.id}" is denied from asking "${target.id}"`,
    };
  }

  const canAsk = caller.askAgent.canAsk ?? [ASK_AGENT_WILDCARD];
  if (!askAgentListMatches(canAsk, target.id)) {
    return {
      allowed: false,
      code: "denied",
      reason: `Agent "${caller.id}" is not allowed to ask "${target.id}"`,
    };
  }

  return { allowed: true };
}

export function resolveConfigPath(configPath?: string): string {
  return configPath === undefined
    ? resolveWorkspaceContract().paths.configPath
    : resolve(configPath);
}

// Derive the .local counterpart path: config.yaml → config.local.yaml
function deriveLocalConfigPath(configPath: string): string {
  return configPath.replace(/\.yaml$/, ".local.yaml");
}

// Keys that must never be copied during merge to prevent prototype pollution.
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

// Deep-merge two plain objects. Local values win. Arrays are replaced entirely.
export function mergeDeep(
  base: Record<string, unknown>,
  override: Record<string, unknown>,
): Record<string, unknown> {
  const result: Record<string, unknown> = { ...base };
  for (const key of Object.keys(override)) {
    if (UNSAFE_KEYS.has(key)) continue;
    const baseVal = base[key];
    const overrideVal = override[key];
    if (
      typeof overrideVal === "object" &&
      overrideVal !== null &&
      !Array.isArray(overrideVal) &&
      typeof baseVal === "object" &&
      baseVal !== null &&
      !Array.isArray(baseVal)
    ) {
      result[key] = mergeDeep(
        baseVal as Record<string, unknown>,
        overrideVal as Record<string, unknown>,
      );
    } else {
      result[key] = overrideVal;
    }
  }
  return result;
}

// Load config.yaml, merge config.local.yaml, then apply the allowlisted instance overlay.
// Exported for use by cron-runner.ts and tests.
function isConfigRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function firstInstanceLeafPath(value: unknown, path: string): string {
  if (!isConfigRecord(value)) return path;
  const keys = Object.keys(value);
  if (keys.length === 0) return path;
  const key = keys[0];
  return firstInstanceLeafPath(value[key], `${path}.${key}`);
}

function rejectInstancePath(path: string): never {
  throw new Error(`Instance config override is not allowed at ${path}`);
}

const INSTANCE_SCALAR_PATHS = new Set([
  "telegramTokenSopsKey",
  "telegramTokenEnv",
  "metricsPort",
  "metricsHost",
  "adminChatId",
  "defaultDeliveryChatId",
  "defaultDeliveryThreadId",
]);

function validateInstanceOverlay(raw: unknown): Record<string, unknown> {
  if (!isConfigRecord(raw)) {
    throw new Error("Instance config must be an object");
  }

  for (const [key, value] of Object.entries(raw)) {
    if (INSTANCE_SCALAR_PATHS.has(key)) {
      if (isConfigRecord(value) || Array.isArray(value)) {
        rejectInstancePath(firstInstanceLeafPath(value, key));
      }
      continue;
    }
    if (key === "triggerInput" || key === "collaboration" || key === "privateTopics" || key === "quietIntake") {
      continue;
    }
    if (key === "behavioralFoundation") {
      if (!isConfigRecord(value) || Object.keys(value).some(k => k !== "root")) {
        rejectInstancePath("behavioralFoundation");
      }
      continue;
    }
    if (key === "discord") {
      if (value !== false) {
        rejectInstancePath(firstInstanceLeafPath(value, "discord"));
      }
      continue;
    }
    if (key === "secrets") {
      if (!isConfigRecord(value)) rejectInstancePath("secrets");
      for (const nestedKey of Object.keys(value)) {
        if (nestedKey !== "sopsFile") {
          rejectInstancePath(firstInstanceLeafPath(value[nestedKey], `secrets.${nestedKey}`));
        }
      }
      continue;
    }
    if (key === "bindingIdentityOverrides") {
      if (!isConfigRecord(value)) rejectInstancePath("bindingIdentityOverrides");
      for (const [label, patch] of Object.entries(value)) {
        const patchPath = `bindingIdentityOverrides.${label}`;
        if (!isConfigRecord(patch)) rejectInstancePath(patchPath);
        for (const [patchKey, patchValue] of Object.entries(patch)) {
          if (patchKey !== "chatId" && patchKey !== "topicId") {
            rejectInstancePath(firstInstanceLeafPath(patchValue, `${patchPath}.${patchKey}`));
          }
        }
      }
      continue;
    }
    rejectInstancePath(firstInstanceLeafPath(value, key));
  }

  return raw;
}

function requireAbsoluteCanonicalAgentWorkspaces(config: Record<string, unknown>): void {
  if (!isConfigRecord(config.agents)) return;
  for (const [agentId, rawAgent] of Object.entries(config.agents)) {
    if (!isConfigRecord(rawAgent) || typeof rawAgent.workspaceCwd !== "string") continue;
    if (!isAbsolute(rawAgent.workspaceCwd)) {
      throw new Error(
        `Instance config requires canonical agents.${agentId}.workspaceCwd to be absolute`,
      );
    }
  }
}

function applyBindingIdentityOverrides(
  canonical: Record<string, unknown>,
  rawOverrides: unknown,
): Record<string, unknown> {
  if (rawOverrides === undefined) return canonical;
  if (!isConfigRecord(rawOverrides)) rejectInstancePath("bindingIdentityOverrides");
  if (!Array.isArray(canonical.bindings)) {
    throw new Error("Instance config bindingIdentityOverrides require canonical bindings");
  }

  const bindings = canonical.bindings.map((binding) =>
    isConfigRecord(binding) ? { ...binding } : binding,
  );
  const patchedPaths = new Map<number, string>();
  for (const [label, rawPatch] of Object.entries(rawOverrides)) {
    const patchPath = `bindingIdentityOverrides.${label}`;
    if (!isConfigRecord(rawPatch)) rejectInstancePath(patchPath);
    const matches = bindings
      .map((binding, index) => ({ binding, index }))
      .filter(({ binding }) => isConfigRecord(binding) && binding.label === label);
    if (matches.length === 0) {
      throw new Error(`${patchPath} does not match a canonical binding label`);
    }
    if (matches.length > 1) {
      throw new Error(`${patchPath} matches a duplicate canonical binding label`);
    }

    const patch: Record<string, unknown> = {};
    for (const key of ["chatId", "topicId"] as const) {
      if (!Object.hasOwn(rawPatch, key)) continue;
      if (typeof rawPatch[key] !== "number") {
        throw new Error(`${patchPath}.${key} must be a number`);
      }
      patch[key] = rawPatch[key];
    }
    bindings[matches[0].index] = {
      ...(matches[0].binding as Record<string, unknown>),
      ...patch,
    };
    patchedPaths.set(matches[0].index, patchPath);
  }

  for (let leftIndex = 0; leftIndex < bindings.length; leftIndex += 1) {
    const left = bindings[leftIndex];
    if (!isConfigRecord(left)) continue;
    const leftTopicIds = new Set<number>();
    if (typeof left.topicId === "number") leftTopicIds.add(left.topicId);
    if (Array.isArray(left.topics)) {
      for (const topic of left.topics) {
        if (isConfigRecord(topic) && typeof topic.topicId === "number") {
          leftTopicIds.add(topic.topicId);
        }
      }
    }
    for (let rightIndex = leftIndex + 1; rightIndex < bindings.length; rightIndex += 1) {
      const right = bindings[rightIndex];
      const nestedTopicCollision = isConfigRecord(right)
        && Array.isArray(right.topics)
        && right.topics.some(
          (topic) => isConfigRecord(topic)
            && typeof topic.topicId === "number"
            && leftTopicIds.has(topic.topicId),
        );
      if (
        !isConfigRecord(right)
        || left.chatId !== right.chatId
        || (left.topicId !== right.topicId
          && !(typeof right.topicId === "number" && leftTopicIds.has(right.topicId))
          && !nestedTopicCollision)
      ) {
        continue;
      }
      const patchPath = patchedPaths.get(rightIndex) ?? patchedPaths.get(leftIndex);
      if (patchPath) {
        throw new Error(`${patchPath} creates an ambiguous Telegram binding route`);
      }
    }
  }
  return { ...canonical, bindings };
}

function mergeInstanceConfig(
  canonical: Record<string, unknown>,
  instance: Record<string, unknown>,
): Record<string, unknown> {
  if (Object.hasOwn(instance, "behavioralFoundation")) {
    const proposed = validateBehavioralFoundation(instance.behavioralFoundation);
    const original = validateBehavioralFoundation(canonical.behavioralFoundation);
    if (!proposed || !original || proposed.root !== original.root) {
      throw new Error("Instance config cannot unset or replace canonical behavioralFoundation.root");
    }
  }
  requireAbsoluteCanonicalAgentWorkspaces(canonical);
  const withBindingIdentity = applyBindingIdentityOverrides(
    canonical,
    instance.bindingIdentityOverrides,
  );
  const mergeBase = { ...withBindingIdentity };
  const genericOverlay = { ...instance };
  delete genericOverlay.bindingIdentityOverrides;
  delete mergeBase.quietIntake;
  delete genericOverlay.quietIntake;
  if (instance.discord === false) {
    delete mergeBase.discord;
    delete genericOverlay.discord;
  }
  if (
    Object.hasOwn(instance, "telegramTokenSopsKey")
    || Object.hasOwn(instance, "telegramTokenEnv")
  ) {
    delete mergeBase.telegramTokenSopsKey;
    delete mergeBase.telegramTokenEnv;
  }
  if (Object.hasOwn(instance, "triggerInput")) {
    delete mergeBase.triggerInput;
  }
  return mergeDeep(mergeBase, genericOverlay);
}

export function loadRawMergedConfig(
  configPath?: string,
  instanceConfigPath?: string,
  checkRootTypes = false,
): Record<string, unknown> {
  const path = resolveConfigPath(configPath);
  const base = (parseYaml(readFileSync(path, "utf8")) as Record<string, unknown>) ?? {};
  if (checkRootTypes && !isConfigRecord(base)) throw new Error("Config must be an object");
  const localPath = deriveLocalConfigPath(path);
  let canonical = base;
  if (existsSync(localPath)) {
    const local = (parseYaml(readFileSync(localPath, "utf8")) as Record<string, unknown>) ?? {};
    if (checkRootTypes && !isConfigRecord(local)) throw new Error("Local config must be an object");
    canonical = mergeDeep(base, local);
  }
  const resolvedInstanceConfigPath = instanceConfigPath
    ? resolve(instanceConfigPath)
    : resolveWorkspaceContract().paths.instanceConfigPath;
  if (!resolvedInstanceConfigPath) return canonical;
  const instance = validateInstanceOverlay(
    (parseYaml(readFileSync(resolvedInstanceConfigPath, "utf8")) as unknown) ?? {},
  );
  return mergeInstanceConfig(canonical, instance);
}

interface RawConfig {
  behavioralFoundation?: unknown;
  secrets?: {
    sopsFile?: string;
  };
  telegramTokenSopsKey?: string;
  telegramTokenEnv?: string;
  agents?: Record<string, unknown>;
  bindings?: unknown[];
  sessionDefaults?: unknown;
  piExtraExtensions?: unknown;
  collaboration?: unknown;
  privateTopics?: unknown;
  quietIntake?: unknown;
  logLevel?: string;
  metricsPort?: number;
  metricsHost?: string;
  discord?: {
    tokenSopsKey?: string;
    tokenEnv?: string;
    bindings?: unknown[];
  };
  adminChatId?: number;
  defaultDeliveryChatId?: number;
  defaultDeliveryThreadId?: number;
  triggerInput?: unknown;
  defaultModel?: unknown;
  defaultFallbackModel?: unknown;
  whisperModel?: unknown;
}

interface LoadConfigOptions {
  resolveSecrets?: boolean | "telegram-only";
  /** Explicit reload validates group edits and resolves the Telegram credential alone. */
  telegramBindingReload?: boolean;
  secretExecFileSync?: ExecFileSyncLike;
  workspaceRoot?: string;
  instanceConfigPath?: string;
}

export function resolveConfigWorkspaceRoot(configPath?: string, workspaceRoot?: string): string {
  if (workspaceRoot) {
    return resolve(workspaceRoot);
  }
  const contract = resolveWorkspaceContract();
  if (configPath === undefined || resolveConfigPath(configPath) === contract.paths.configPath) {
    return contract.paths.workspaceRoot;
  }
  return dirname(resolveConfigPath(configPath));
}

function validateAskAgentList(
  raw: unknown,
  agentId: string,
  fieldName: "canAsk" | "deny",
  knownAgentIds?: ReadonlySet<string>,
): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    throw new Error(`Agent "${agentId}" askAgent.${fieldName} must be an array`);
  }

  const values = raw.map((entry, index) => {
    if (typeof entry !== "string" || entry.trim() === "") {
      throw new Error(`Agent "${agentId}" askAgent.${fieldName}[${index}] must be a non-empty agent id or "*"`);
    }
    return entry.trim();
  });

  if (values.includes(ASK_AGENT_WILDCARD) && values.length > 1) {
    throw new Error(`Agent "${agentId}" askAgent.${fieldName} cannot combine "*" with agent ids`);
  }

  if (knownAgentIds) {
    for (const [index, value] of values.entries()) {
      if (value !== ASK_AGENT_WILDCARD && !knownAgentIds.has(value)) {
        throw new Error(`Agent "${agentId}" askAgent.${fieldName}[${index}] references unknown agent "${value}"`);
      }
    }
  }

  return values;
}

function validateAskAgentConfig(
  raw: unknown,
  agentId: string,
  knownAgentIds?: ReadonlySet<string>,
): AskAgentConfig | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(`Agent "${agentId}" askAgent must be an object`);
  }

  const obj = raw as Record<string, unknown>;
  if (typeof obj.enabled !== "boolean") {
    throw new Error(`Agent "${agentId}" askAgent.enabled must be a boolean`);
  }

  const canAsk = validateAskAgentList(obj.canAsk, agentId, "canAsk", knownAgentIds);
  const deny = validateAskAgentList(obj.deny, agentId, "deny", knownAgentIds);

  return {
    enabled: obj.enabled,
    canAsk: obj.enabled ? (canAsk ?? [ASK_AGENT_WILDCARD]) : canAsk,
    deny,
  };
}

export function validateWorkerRuntime(worker: unknown, id: string): NonNullable<AgentConfig["workerRuntime"]> {
  if (!isConfigRecord(worker)
    || Object.keys(worker).some(key => !["socketPath", "workerUid", "controllerName", "scheduledLlm", "inboundConsultation"].includes(key))
    || typeof worker.socketPath !== "string" || !isAbsolute(worker.socketPath)
    || normalize(worker.socketPath) !== worker.socketPath || /[\u0000-\u001f\u007f]/u.test(worker.socketPath)
    || Buffer.byteLength(worker.socketPath) >= 104
    || typeof worker.workerUid !== "number" || !Number.isSafeInteger(worker.workerUid)
    || worker.workerUid <= 0 || worker.workerUid === process.getuid?.()
    || typeof worker.controllerName !== "string" || !/^[a-zA-Z_][a-zA-Z0-9_.-]*$/.test(worker.controllerName)
    || !/^[a-zA-Z0-9_-]{1,80}$/.test(id)) {
    throw new Error(`Agent "${id}" workerRuntime requires a canonical socketPath, a distinct nonroot workerUid, and a controllerName`);
  }
  if (worker.scheduledLlm !== undefined && typeof worker.scheduledLlm !== "boolean") {
    throw new Error(`Agent "${id}" workerRuntime.scheduledLlm must be a boolean`);
  }
  if (worker.inboundConsultation !== undefined && typeof worker.inboundConsultation !== "boolean") {
    throw new Error(`Agent "${id}" workerRuntime.inboundConsultation must be a boolean`);
  }
  return { socketPath: worker.socketPath, workerUid: worker.workerUid, controllerName: worker.controllerName,
    ...(worker.scheduledLlm === undefined ? {} : { scheduledLlm: worker.scheduledLlm }),
    ...(worker.inboundConsultation === undefined ? {} : { inboundConsultation: worker.inboundConsultation }) };
}

export function validateAgent(
  raw: unknown,
  id: string,
  defaultModel?: string,
  workspaceRoot?: string,
  knownAgentIds?: ReadonlySet<string>,
): AgentConfig {
  if (typeof raw !== "object" || raw === null) {
    throw new Error(`Agent "${id}" must be an object`);
  }
  const obj = raw as Record<string, unknown>;
  const askAgent = validateAskAgentConfig(obj.askAgent, id, knownAgentIds);
  const workerRuntime = obj.workerRuntime === undefined ? undefined : validateWorkerRuntime(obj.workerRuntime, id);
  if (Object.hasOwn(obj, "behavioralFoundation") || Object.hasOwn(obj, "behavioralFoundationRoot")) {
    throw new Error(`Agent "${id}": behavioralFoundation.root is deployment-global, not a per-agent setting`);
  }
  if (typeof obj.workspaceCwd !== "string") {
    throw new Error(`Agent "${id}" missing workspaceCwd`);
  }
  if (obj.model !== undefined && typeof obj.model !== "string") {
    throw new Error(`Agent "${id}" has invalid model (must be a string)`);
  }
  if (typeof obj.model === "string" && obj.model.trim() === "") {
    throw new Error(`Agent "${id}" has invalid model (must be a non-empty string)`);
  }
  if (obj.provider === "claude") {
    throw new Error(
      `Agent "${id}" uses provider "claude", but the Claude runtime has been removed; remove provider or set provider: "pi"`,
    );
  }
  if (obj.provider !== undefined && obj.provider !== "pi") {
    throw new Error(`Agent "${id}" has invalid provider "${String(obj.provider)}" (must be "pi"; Claude runtime was removed)`);
  }
  // Pi is now the only runtime, and Pi agents require explicit model pins.
  // Keep validating defaultModel for old configs, but do not inherit it here.
  if (obj.model === undefined) {
    const defaultHint = defaultModel !== undefined ? "; top-level defaultModel is no longer inherited by Pi agents" : "";
    throw new Error(`Agent "${id}" missing model (Pi agents must set an explicit model${defaultHint})`);
  }
  const model = obj.model;
  let codexFast: AgentConfig["codexFast"];
  if (obj.codexFast !== undefined) {
    const fast = obj.codexFast;
    if (!isConfigRecord(fast) || Object.keys(fast).some(key => !["provider", "model"].includes(key)) ||
        fast.provider !== "openai-codex" || typeof fast.model !== "string" ||
        !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(fast.model) ||
        (model.includes("/") ? model : `openai-codex/${model}`) !== `openai-codex/${fast.model}`) {
      throw new Error(`Agent "${id}" codexFast must pin its exact openai-codex provider/model`);
    }
    codexFast = { provider: "openai-codex", model: fast.model };
  }

  if (obj.fallbackModel !== undefined) {
    throw new Error(
      `Agent "${id}" uses fallbackModel, but fallback models were removed with the Claude runtime; remove fallbackModel`,
    );
  }
  if (obj.effort !== undefined) {
    throw new Error(
      `Agent "${id}" uses effort, but effort was replaced by Pi thinking; use thinking: off|minimal|low|medium|high|xhigh`,
    );
  }
  if (obj.maxTurns !== undefined) {
    throw new Error(
      `Agent "${id}" uses maxTurns, but Pi sessions do not support this setting; remove maxTurns`,
    );
  }
  if (obj.allowedTools !== undefined) {
    throw new Error(
      `Agent "${id}" uses allowedTools, but Pi sessions do not support this setting; remove allowedTools`,
    );
  }
  if (
    obj.thinking !== undefined &&
    (typeof obj.thinking !== "string" || !PI_THINKING_LEVELS.includes(obj.thinking as typeof PI_THINKING_LEVELS[number]))
  ) {
    throw new Error(
      `Agent "${id}" has invalid thinking "${String(obj.thinking)}" (must be one of: ${PI_THINKING_LEVELS.join(", ")})`,
    );
  }
  return {
    id: String(obj.id ?? id),
    workspaceCwd: workspaceRoot === undefined
      ? obj.workspaceCwd
      : resolveAgentWorkspaceCwd(workspaceRoot, obj.workspaceCwd),
    model,
    systemPrompt: typeof obj.systemPrompt === "string" ? obj.systemPrompt : undefined,
    thinking: obj.thinking as AgentConfig["thinking"] | undefined,
    provider: "pi",
    askAgent,
    codexFast,
    ...(workerRuntime ? { workerRuntime } : {}),
  };
}

function validateBinding(raw: unknown, index: number, telegramBindingReload = false): TelegramBinding {
  if (typeof raw !== "object" || raw === null) {
    throw new Error(`Binding[${index}] must be an object`);
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.chatId !== "number") {
    throw new Error(`Binding[${index}] missing chatId (number)`);
  }
  if (typeof obj.agentId !== "string") {
    throw new Error(`Binding[${index}] missing agentId`);
  }
  if (obj.kind !== "dm" && obj.kind !== "group") {
    throw new Error(`Binding[${index}] has invalid kind "${String(obj.kind)}" (must be "dm" or "group")`);
  }
  const kind = obj.kind;
  if (obj.topics !== undefined && kind !== "group") {
    throw new Error(`Binding[${index}] has topics but kind is "${kind}" (topics are only valid for groups)`);
  }
  if (obj.topicId !== undefined && obj.topics !== undefined) {
    throw new Error(`Binding[${index}] cannot have both topicId and topics`);
  }
  const strictGroup = telegramBindingReload && kind === "group";
  if (strictGroup) {
    if (!Number.isSafeInteger(obj.chatId) || obj.chatId >= 0) {
      throw new Error(`Binding[${index}].chatId must be a negative safe integer for a Telegram group`);
    }
    if (obj.topicId !== undefined && (!Number.isSafeInteger(obj.topicId) || (obj.topicId as number) < 0)) {
      throw new Error(`Binding[${index}].topicId must be a non-negative safe integer`);
    }
    if (obj.requireMention !== undefined && typeof obj.requireMention !== "boolean") {
      throw new Error(`Binding[${index}].requireMention must be a boolean`);
    }
  }
  return {
    chatId: obj.chatId,
    agentId: obj.agentId,
    kind,
    topicId: typeof obj.topicId === "number" ? obj.topicId : undefined,
    label: typeof obj.label === "string" ? obj.label : undefined,
    requireMention: typeof obj.requireMention === "boolean" ? obj.requireMention : undefined,
    topics: validateTopics(obj.topics, index, strictGroup),
    voiceTranscriptEcho: typeof obj.voiceTranscriptEcho === "boolean" ? obj.voiceTranscriptEcho : undefined,
    typingIndicator: typeof obj.typingIndicator === "boolean" ? obj.typingIndicator : undefined,
  };
}

function validateTopics(raw: unknown, bindingIndex: number, strictGroup: boolean): TopicOverride[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) {
    throw new Error(`Binding[${bindingIndex}].topics must be an array`);
  }
  return raw.map((t, i) => {
    if (typeof t !== "object" || t === null) {
      throw new Error(`Binding[${bindingIndex}].topics[${i}] must be an object`);
    }
    const obj = t as Record<string, unknown>;
    const path = `Binding[${bindingIndex}].topics[${i}]`;
    if (typeof obj.topicId !== "number") {
      throw new Error(`${path} missing topicId (number)`);
    }
    if (strictGroup) {
      if (!Number.isSafeInteger(obj.topicId) || obj.topicId < 0) {
        throw new Error(`${path}.topicId must be a non-negative safe integer`);
      }
      if (obj.agentId !== undefined && (typeof obj.agentId !== "string" || !obj.agentId)) {
        throw new Error(`${path}.agentId must be a non-empty string`);
      }
      if (obj.requireMention !== undefined && typeof obj.requireMention !== "boolean") {
        throw new Error(`${path}.requireMention must be a boolean`);
      }
    }
    return {
      topicId: obj.topicId,
      agentId: typeof obj.agentId === "string" ? obj.agentId : undefined,
      requireMention: typeof obj.requireMention === "boolean" ? obj.requireMention : undefined,
    };
  });
}

export function validateDiscordChannels(raw: unknown, bindingIndex: number): DiscordChannelOverride[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) {
    throw new Error(`discord.bindings[${bindingIndex}].channels must be an array`);
  }
  return raw.map((c, i) => {
    if (typeof c !== "object" || c === null) {
      throw new Error(`discord.bindings[${bindingIndex}].channels[${i}] must be an object`);
    }
    const obj = c as Record<string, unknown>;
    if (typeof obj.channelId !== "string") {
      throw new Error(`discord.bindings[${bindingIndex}].channels[${i}] missing channelId (string)`);
    }
    return {
      channelId: obj.channelId,
      agentId: typeof obj.agentId === "string" ? obj.agentId : undefined,
      label: typeof obj.label === "string" ? obj.label : undefined,
      requireMention: typeof obj.requireMention === "boolean" ? obj.requireMention : undefined,
      typingIndicator: typeof obj.typingIndicator === "boolean" ? obj.typingIndicator : undefined,
    };
  });
}

export function validateDiscordBinding(raw: unknown, index: number): DiscordBinding {
  if (typeof raw !== "object" || raw === null) {
    throw new Error(`discord.bindings[${index}] must be an object`);
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.guildId !== "string") {
    throw new Error(`discord.bindings[${index}] missing guildId (string)`);
  }
  if (typeof obj.agentId !== "string") {
    throw new Error(`discord.bindings[${index}] missing agentId`);
  }
  if (obj.kind !== "dm" && obj.kind !== "channel") {
    throw new Error(`discord.bindings[${index}] has invalid kind "${String(obj.kind)}" (must be "dm" or "channel")`);
  }
  if (obj.channelId !== undefined && typeof obj.channelId !== "string") {
    throw new Error(`discord.bindings[${index}] channelId must be a string if provided`);
  }
  if (obj.kind === "dm" && obj.channelId === undefined) {
    throw new Error(`discord.bindings[${index}] kind "dm" requires channelId`);
  }
  if (obj.channels !== undefined && obj.channelId !== undefined) {
    throw new Error(`discord.bindings[${index}] cannot have both channelId and channels`);
  }
  return {
    channelId: typeof obj.channelId === "string" ? obj.channelId : undefined,
    guildId: obj.guildId,
    agentId: obj.agentId,
    kind: obj.kind,
    label: typeof obj.label === "string" ? obj.label : undefined,
    requireMention: typeof obj.requireMention === "boolean" ? obj.requireMention : undefined,
    typingIndicator: typeof obj.typingIndicator === "boolean" ? obj.typingIndicator : undefined,
    channels: validateDiscordChannels(obj.channels, index),
  };
}

function validateDiscordConfig(
  raw: RawConfig["discord"],
  agents: Record<string, AgentConfig>,
  sopsFile: string | undefined,
  options: LoadConfigOptions = {},
): DiscordConfig | undefined {
  if (!raw) return undefined;
  const legacyKey = findLegacyConfigKey(raw, LEGACY_DISCORD_SERVICE_KEY_RE);
  if (legacyKey) {
    throw new Error(
      `discord.${legacyKey} is no longer supported; migrate to discord.tokenSopsKey with secrets.sopsFile or discord.tokenEnv`,
    );
  }
  const tokenSopsKey = optionalConfigString(raw.tokenSopsKey, "discord.tokenSopsKey");
  const tokenEnv = optionalConfigString(raw.tokenEnv, "discord.tokenEnv");
  validateConfiguredSopsSource(sopsFile, tokenSopsKey, "discord.tokenSopsKey");
  if (!tokenSopsKey && !tokenEnv) {
    throw new Error("discord requires a token source (discord.tokenSopsKey with secrets.sopsFile, or discord.tokenEnv)");
  }
  const token = options.resolveSecrets === false
    ? CONFIGURED_SECRET_PLACEHOLDER
    : resolveSecret({
      sopsFile,
      sopsKey: tokenSopsKey,
      envVar: tokenEnv,
      fieldName: "discord.token",
      execFileSync: options.secretExecFileSync,
    });
  if (!Array.isArray(raw.bindings) || raw.bindings.length === 0) {
    throw new Error("discord.bindings must be a non-empty array");
  }
  const bindings = raw.bindings.map((b, i) => {
    const binding = validateDiscordBinding(b, i);
    if (!agents[binding.agentId]) {
      throw new Error(`discord.bindings[${i}] references unknown agent "${binding.agentId}"`);
    }
    if (binding.channels) {
      for (const [j, channel] of binding.channels.entries()) {
        if (channel.agentId && !agents[channel.agentId]) {
          throw new Error(`discord.bindings[${i}].channels[${j}] references unknown agent "${channel.agentId}"`);
        }
      }
    }
    return binding;
  });
  return { token, bindings };
}

export function validateSessionDefaults(raw: unknown): SessionDefaults {
  if (typeof raw !== "object" || raw === null) {
    return { idleTimeoutMs: 3600000, maxConcurrentSessions: 12, maxMessageAgeMs: 600000, requireMention: true, maxMediaBytes: DEFAULT_MAX_MEDIA_BYTES };
  }
  const obj = raw as Record<string, unknown>;

  let idleTimeoutMs = 3600000;
  if (typeof obj.idleTimeoutMs === "number") {
    if (!Number.isFinite(obj.idleTimeoutMs) || obj.idleTimeoutMs <= 0) {
      throw new Error(`Invalid idleTimeoutMs: ${obj.idleTimeoutMs} (must be a finite positive number)`);
    }
    idleTimeoutMs = obj.idleTimeoutMs;
  }

  let maxConcurrentSessions = 12;
  if (typeof obj.maxConcurrentSessions === "number") {
    if (!Number.isInteger(obj.maxConcurrentSessions) || obj.maxConcurrentSessions <= 0) {
      throw new Error(`Invalid maxConcurrentSessions: ${obj.maxConcurrentSessions} (must be a positive integer)`);
    }
    maxConcurrentSessions = obj.maxConcurrentSessions;
  }

  let maxMessageAgeMs = 600000;
  if (typeof obj.maxMessageAgeMs === "number") {
    if (!Number.isFinite(obj.maxMessageAgeMs) || obj.maxMessageAgeMs <= 0) {
      throw new Error(`Invalid maxMessageAgeMs: ${obj.maxMessageAgeMs} (must be a finite positive number)`);
    }
    maxMessageAgeMs = obj.maxMessageAgeMs;
  }

  let requireMention = true;
  if (obj.requireMention !== undefined) {
    if (typeof obj.requireMention !== "boolean") {
      throw new Error(`Invalid requireMention: ${obj.requireMention} (must be a boolean)`);
    }
    requireMention = obj.requireMention;
  }

  let maxMediaBytes = DEFAULT_MAX_MEDIA_BYTES;
  if (obj.maxMediaBytes !== undefined) {
    if (typeof obj.maxMediaBytes !== "number" || !Number.isFinite(obj.maxMediaBytes) || obj.maxMediaBytes <= 0) {
      throw new Error(`Invalid maxMediaBytes: ${obj.maxMediaBytes} (must be a finite positive number)`);
    }
    maxMediaBytes = obj.maxMediaBytes;
  }

  return { idleTimeoutMs, maxConcurrentSessions, maxMessageAgeMs, requireMention, maxMediaBytes };
}

export function validatePiExtraExtensions(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    throw new Error("piExtraExtensions must be an array of absolute path strings");
  }

  return raw.map((entry, index) => {
    if (typeof entry !== "string") {
      throw new Error(`piExtraExtensions[${index}] must be a non-empty absolute path string`);
    }
    const trimmed = entry.trim();
    if (trimmed === "") {
      throw new Error(`piExtraExtensions[${index}] must be a non-empty absolute path string`);
    }
    if (!isAbsolute(trimmed)) {
      throw new Error(`piExtraExtensions[${index}] must be an absolute path`);
    }
    return trimmed;
  });
}

function optionalConfigString(value: unknown, fieldName: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new Error(`${fieldName} must be a string`);
  }
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

function resolveWhisperModelPath(value: unknown): string {
  if (value === undefined) return DEFAULT_WHISPER_MODEL_PATH;
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error("whisperModel must be a non-empty string");
  }
  const configuredPath = value.trim();
  const expandedPath = configuredPath.startsWith("~/")
    ? resolve(homedir(), configuredPath.slice(2))
    : configuredPath;
  if (!isAbsolute(expandedPath)) {
    throw new Error("whisperModel must be an absolute path or start with ~/");
  }
  return expandedPath;
}

function resolveConfiguredSopsFile(raw: RawConfig, controlWorkspaceRoot: string): string | undefined {
  if (raw.secrets === undefined) return undefined;
  if (typeof raw.secrets !== "object" || raw.secrets === null || Array.isArray(raw.secrets)) {
    throw new Error("secrets must be an object");
  }
  const sopsFile = optionalConfigString(raw.secrets.sopsFile, "secrets.sopsFile");
  if (!sopsFile) return undefined;
  return resolve(controlWorkspaceRoot, sopsFile);
}

function validateConfiguredSopsSource(
  sopsFile: string | undefined,
  sopsKey: string | undefined,
  fieldName: string,
): void {
  if (!sopsKey) return;
  try {
    sopsExtractExpression(sopsKey);
  } catch {
    throw new Error(`${fieldName} must be a dot path with segments matching [A-Za-z0-9_-]+`);
  }
  if (!sopsFile) {
    throw new Error(`${fieldName} requires secrets.sopsFile`);
  }
}

const TRIGGER_INPUT_HOSTS = new Set<TriggerInputConfig["host"]>([
  "127.0.0.1",
  "::1",
  "localhost",
]);
const TRIGGER_INPUT_BEARER = /^[\x21-\x7e]{16,8192}$/;

const TRIGGER_INPUT_KEYS = new Set([
  "port",
  "host",
  "path",
  "bearerSopsKey",
  "bearerEnv",
  "chatId",
  "threadId",
]);

function validateTriggerInput(
  raw: unknown,
  bindings: TelegramBinding[],
  agents: BotConfig["agents"],
  telegramToken: string | undefined,
  sopsFile: string | undefined,
  options: LoadConfigOptions,
): TriggerInputConfig | undefined {
  if (raw === undefined) return undefined;
  if (!isConfigRecord(raw)) {
    throw new Error("triggerInput must be an object");
  }
  for (const key of Object.keys(raw)) {
    if (!TRIGGER_INPUT_KEYS.has(key)) {
      throw new Error(`triggerInput.${key} is not supported`);
    }
  }

  if (!Number.isInteger(raw.port) || (raw.port as number) < 1 || (raw.port as number) > 65535) {
    throw new Error("triggerInput.port must be an integer between 1 and 65535");
  }

  let host: TriggerInputConfig["host"] = "127.0.0.1";
  if (raw.host !== undefined) {
    if (typeof raw.host !== "string" || !TRIGGER_INPUT_HOSTS.has(raw.host as TriggerInputConfig["host"])) {
      throw new Error("triggerInput.host must be one of 127.0.0.1, ::1, or localhost");
    }
    host = raw.host as TriggerInputConfig["host"];
  }

  let path = "/trigger";
  if (raw.path !== undefined) {
    if (typeof raw.path !== "string" || !/^\/[^\s?#]*$/.test(raw.path)) {
      throw new Error("triggerInput.path must be an absolute HTTP path without whitespace, query, or fragment");
    }
    path = raw.path;
  }

  const bearerSopsKey = optionalConfigString(raw.bearerSopsKey, "triggerInput.bearerSopsKey");
  const bearerEnv = optionalConfigString(raw.bearerEnv, "triggerInput.bearerEnv");
  if ((bearerSopsKey ? 1 : 0) + (bearerEnv ? 1 : 0) !== 1) {
    throw new Error("triggerInput requires exactly one of bearerSopsKey or bearerEnv");
  }
  validateConfiguredSopsSource(sopsFile, bearerSopsKey, "triggerInput.bearerSopsKey");

  if (!Number.isSafeInteger(raw.chatId) || raw.chatId === 0) {
    throw new Error("triggerInput.chatId must be a non-zero safe integer");
  }
  const chatId = raw.chatId as number;

  let threadId: number | undefined;
  if (raw.threadId !== undefined) {
    if (!Number.isSafeInteger(raw.threadId) || (raw.threadId as number) < 0) {
      throw new Error("triggerInput.threadId must be a non-negative safe integer");
    }
    threadId = raw.threadId as number;
  }

  if (bindings.length === 0) {
    throw new Error("triggerInput requires a configured Telegram binding");
  }
  if (!telegramToken) {
    throw new Error("triggerInput requires a resolved Telegram token");
  }
  const binding = resolveBinding(chatId, bindings, threadId);
  if (!binding) {
    throw new Error("triggerInput chatId/threadId does not match a configured Telegram binding");
  }
  if (agents[binding.agentId]?.workerRuntime) throw new Error("Trigger input cannot target a worker-routed agent");

  const bearer = options.resolveSecrets === false
    ? CONFIGURED_SECRET_PLACEHOLDER
    : resolveSecret({
      sopsFile,
      sopsKey: bearerSopsKey,
      envVar: bearerEnv,
      fieldName: "triggerInput.bearer",
      execFileSync: options.secretExecFileSync,
    });
  if (options.resolveSecrets !== false && !TRIGGER_INPUT_BEARER.test(bearer)) {
    throw new Error("triggerInput.bearer must be 16 to 8192 printable ASCII bytes");
  }

  return {
    port: raw.port as number,
    host,
    path,
    bearer,
    chatId,
    threadId,
  };
}

function findLegacyConfigKey(raw: object, keyPattern: RegExp): string | undefined {
  return Object.keys(raw).find((key) => keyPattern.test(key));
}

export function loadTelegramToken(configPath?: string, options: LoadConfigOptions = {}): string {
  const raw: RawConfig = loadRawMergedConfig(configPath, options.instanceConfigPath) as RawConfig;
  const workspaceRoot = resolveConfigWorkspaceRoot(configPath, options.workspaceRoot);
  const sopsFile = resolveConfiguredSopsFile(raw, workspaceRoot);
  const legacyTelegramKey = findLegacyConfigKey(raw, LEGACY_TELEGRAM_SERVICE_KEY_RE);
  if (legacyTelegramKey) {
    throw new Error(
      `${legacyTelegramKey} is no longer supported; migrate to telegramTokenSopsKey with secrets.sopsFile or telegramTokenEnv`,
    );
  }
  const telegramTokenSopsKey = optionalConfigString(raw.telegramTokenSopsKey, "telegramTokenSopsKey");
  const telegramTokenEnv = optionalConfigString(raw.telegramTokenEnv, "telegramTokenEnv");
  validateConfiguredSopsSource(sopsFile, telegramTokenSopsKey, "telegramTokenSopsKey");
  if (!telegramTokenSopsKey && !telegramTokenEnv) {
    throw new Error("Telegram delivery requires a token source (telegramTokenSopsKey with secrets.sopsFile, or telegramTokenEnv)");
  }
  return options.resolveSecrets === false
    ? CONFIGURED_SECRET_PLACEHOLDER
    : resolveSecret({
      sopsFile,
      sopsKey: telegramTokenSopsKey,
      envVar: telegramTokenEnv,
      fieldName: "telegramToken",
      execFileSync: options.secretExecFileSync,
    });
}

export function validateCollaboration(raw: unknown): BotConfig["collaboration"] {
  if (raw === undefined || raw === false) return undefined;
  if (!isConfigRecord(raw) || Object.keys(raw).some(key => key !== "socketPath") ||
      typeof raw.socketPath !== "string" || !isAbsolute(raw.socketPath) ||
      raw.socketPath.includes("\0") || Buffer.byteLength(raw.socketPath) > 100) {
    throw new Error("collaboration must be false or { socketPath: an absolute Unix-socket path of at most 100 bytes }");
  }
  return { socketPath: raw.socketPath };
}

/** Config schema: one optional deployment-global absolute publication root. */
export function validateBehavioralFoundation(raw: unknown): BotConfig["behavioralFoundation"] {
  if (raw === undefined) return undefined;
  if (!isConfigRecord(raw) || Object.keys(raw).some(k => k !== "root") ||
      typeof raw.root !== "string" || !isAbsolute(raw.root) || /[\0\r\n]/.test(raw.root)) {
    throw new Error("behavioralFoundation must be { root: an absolute publication directory path }");
  }
  return { root: raw.root };
}

export function validatePrivateTopics(raw: unknown): BotConfig["privateTopics"] {
  if (raw === undefined || raw === false) return undefined;
  if (!isConfigRecord(raw) || Object.keys(raw).some(key => !["enabled", "maxNameGraphemes"].includes(key)) ||
      typeof raw.enabled !== "boolean" ||
      (raw.maxNameGraphemes !== undefined && (!Number.isSafeInteger(raw.maxNameGraphemes) || (raw.maxNameGraphemes as number) < 1 || (raw.maxNameGraphemes as number) > 128))) {
    throw new Error("privateTopics must be false or { enabled: boolean, maxNameGraphemes?: 1..128 }");
  }
  return raw.enabled ? { enabled: true, maxNameGraphemes: raw.maxNameGraphemes as number ?? 17 } : undefined;
}

export function loadConfig(configPath?: string, options: LoadConfigOptions = {}): BotConfig {
  const raw: RawConfig = loadRawMergedConfig(configPath, options.instanceConfigPath, options.telegramBindingReload) as RawConfig;
  const resolveTelegramToken = options.telegramBindingReload || options.resolveSecrets !== false;
  const workspaceRoot = resolveConfigWorkspaceRoot(configPath, options.workspaceRoot);

  if (!raw || typeof raw !== "object") {
    throw new Error("Config file is empty or invalid");
  }
  const sopsFile = resolveConfiguredSopsFile(raw, workspaceRoot);

  // Validate top-level defaults for migration clarity. Agents no longer inherit
  // defaultModel now that Pi is the only runtime.
  if (raw.defaultModel !== undefined && typeof raw.defaultModel !== "string") {
    throw new Error(`Invalid defaultModel: must be a string`);
  }
  if (raw.defaultFallbackModel !== undefined) {
    throw new Error(`defaultFallbackModel was removed with the Claude runtime; remove defaultFallbackModel`);
  }
  const defaultModel = typeof raw.defaultModel === "string" ? raw.defaultModel : undefined;
  const piExtraExtensions = validatePiExtraExtensions(raw.piExtraExtensions);
  const collaboration = validateCollaboration(raw.collaboration);
  const behavioralFoundation = validateBehavioralFoundation(raw.behavioralFoundation);
  const privateTopics = validatePrivateTopics(raw.privateTopics);
  const whisperModelPath = resolveWhisperModelPath(raw.whisperModel);

  // Validate agents (needed before validating bindings)
  if (!raw.agents || typeof raw.agents !== "object") {
    throw new Error("Missing agents in config");
  }
  const agents: Record<string, AgentConfig> = {};
  const knownAgentIds = new Set(Object.keys(raw.agents));
  for (const [id, agentRaw] of Object.entries(raw.agents)) {
    agents[id] = { ...validateAgent(agentRaw, id, defaultModel, workspaceRoot, knownAgentIds), id };
    if (behavioralFoundation) agents[id].behavioralFoundationRoot = behavioralFoundation.root;
  }

  // Reload also verifies the credential when the candidate removes every Telegram binding.
  const legacyTelegramKey = findLegacyConfigKey(raw, LEGACY_TELEGRAM_SERVICE_KEY_RE);
  if (legacyTelegramKey) {
    throw new Error(
      `${legacyTelegramKey} is no longer supported; migrate to telegramTokenSopsKey with secrets.sopsFile or telegramTokenEnv`,
    );
  }
  const telegramTokenSopsKey = optionalConfigString(raw.telegramTokenSopsKey, "telegramTokenSopsKey");
  const telegramTokenEnv = optionalConfigString(raw.telegramTokenEnv, "telegramTokenEnv");
  validateConfiguredSopsSource(sopsFile, telegramTokenSopsKey, "telegramTokenSopsKey");
  if (options.telegramBindingReload && raw.bindings !== undefined && !Array.isArray(raw.bindings)) {
    throw new Error("bindings must be an array");
  }
  const rawTelegramBindings = Array.isArray(raw.bindings) ? raw.bindings : [];
  const hasTelegramBindings = rawTelegramBindings.length > 0;
  let telegramToken: string | undefined;
  if ((hasTelegramBindings || options.telegramBindingReload) && (telegramTokenSopsKey || telegramTokenEnv)) {
    telegramToken = resolveTelegramToken
      ? resolveSecret({
        sopsFile,
        sopsKey: telegramTokenSopsKey,
        envVar: telegramTokenEnv,
        fieldName: "telegramToken",
        execFileSync: options.secretExecFileSync,
      })
      : CONFIGURED_SECRET_PLACEHOLDER;
  }

  // Validate Telegram bindings (optional if Discord is configured)
  let bindings: TelegramBinding[] = [];
  if (hasTelegramBindings) {
    if (!telegramToken) {
      throw new Error("Telegram bindings require a token source (telegramTokenSopsKey with secrets.sopsFile, or telegramTokenEnv)");
    }
    bindings = rawTelegramBindings.map((b, i) => {
      const binding = validateBinding(b, i, options.telegramBindingReload);
      if (!agents[binding.agentId]) {
        throw new Error(`Binding[${i}] references unknown agent "${binding.agentId}"`);
      }
      if (binding.topics) {
        for (const [j, topic] of binding.topics.entries()) {
          if (topic.agentId && !agents[topic.agentId]) {
            throw new Error(`Binding[${i}].topics[${j}] references unknown agent "${topic.agentId}"`);
          }
        }
      }
      return binding;
    });
  }

  // Validate Discord config (optional)
  const otherSecretOptions = options.telegramBindingReload || options.resolveSecrets === "telegram-only"
    ? { ...options, resolveSecrets: false } : options;
  const discord = validateDiscordConfig(raw.discord, agents, sopsFile, otherSecretOptions);

  const triggerInput = validateTriggerInput(
    raw.triggerInput,
    bindings,
    agents,
    telegramToken,
    sopsFile,
    otherSecretOptions,
  );

  // At least one platform must be configured
  if (bindings.length === 0 && !discord) {
    throw new Error("At least one platform must be configured (Telegram bindings or discord section)");
  }

  const sessionDefaults = validateSessionDefaults(raw.sessionDefaults);
  const quietIntake = validateQuietIntake(raw.quietIntake, { agents, bindings, sessionDefaults });

  // Log level: env var overrides config file
  const logLevel = parseLogLevel(process.env.LOG_LEVEL) ?? parseLogLevel(raw.logLevel);

  // Metrics port (optional — if not set, metrics endpoint is disabled)
  let metricsPort: number | undefined;
  if (typeof raw.metricsPort === "number") {
    if (!Number.isInteger(raw.metricsPort) || raw.metricsPort < 1 || raw.metricsPort > 65535) {
      throw new Error(`Invalid metricsPort: ${raw.metricsPort} (must be an integer between 1 and 65535)`);
    }
    metricsPort = raw.metricsPort;
  }

  // Metrics listen host (optional — defaults to "127.0.0.1" in startMetricsServer).
  // Set to "0.0.0.0" when scrape source is reachable only via a non-loopback
  // interface (e.g. on Linux when Prometheus container scrapes via
  // host.docker.internal — that resolves to docker bridge gateway, not loopback).
  // Firewall must restrict external access separately.
  let metricsHost: string | undefined;
  if (raw.metricsHost !== undefined) {
    if (typeof raw.metricsHost !== "string" || raw.metricsHost.trim() === "") {
      throw new Error(`Invalid metricsHost: must be a non-empty string`);
    }
    metricsHost = raw.metricsHost.trim();
  }

  // adminChatId (optional — used by cron-runner for delivery failure notifications)
  let adminChatId: number | undefined;
  if (raw.adminChatId !== undefined) {
    if (!Number.isSafeInteger(raw.adminChatId) || raw.adminChatId === 0) {
      throw new Error(`Invalid adminChatId: ${raw.adminChatId} (must be a non-zero safe integer)`);
    }
    adminChatId = raw.adminChatId;
  }

  // defaultDeliveryChatId (optional — used by cron-runner as fallback delivery target)
  let defaultDeliveryChatId: number | undefined;
  if (raw.defaultDeliveryChatId !== undefined) {
    if (!Number.isSafeInteger(raw.defaultDeliveryChatId) || raw.defaultDeliveryChatId === 0) {
      throw new Error(`Invalid defaultDeliveryChatId: ${raw.defaultDeliveryChatId} (must be a non-zero safe integer)`);
    }
    defaultDeliveryChatId = raw.defaultDeliveryChatId;
  }

  // defaultDeliveryThreadId (optional — used with defaultDeliveryChatId)
  let defaultDeliveryThreadId: number | undefined;
  if (raw.defaultDeliveryThreadId !== undefined) {
    if (!Number.isSafeInteger(raw.defaultDeliveryThreadId) || raw.defaultDeliveryThreadId <= 0) {
      throw new Error(`Invalid defaultDeliveryThreadId: ${raw.defaultDeliveryThreadId} (must be a positive safe integer)`);
    }
    defaultDeliveryThreadId = raw.defaultDeliveryThreadId;
  }

  return { telegramToken, agents, behavioralFoundation, bindings, sessionDefaults, whisperModelPath, piExtraExtensions, collaboration, privateTopics, quietIntake, logLevel, metricsPort, metricsHost, discord, adminChatId, defaultDeliveryChatId, defaultDeliveryThreadId, triggerInput };
}

function realpathOrResolve(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function isDirectEntrypoint(): boolean {
  const entrypoint = process.argv[1];
  return entrypoint !== undefined
    && realpathOrResolve(entrypoint) === realpathOrResolve(fileURLToPath(import.meta.url));
}

// CLI: validate config
const validateWithoutSecrets = process.argv.includes("--validate-structure") || process.argv.includes("--no-resolve-secrets");
if (isDirectEntrypoint() && (process.argv.includes("--validate") || validateWithoutSecrets)) {
  try {
    const config = loadConfig(undefined, { resolveSecrets: !validateWithoutSecrets });
    log.info("config", "Config valid.");
    log.info("config", `  Agents: ${Object.keys(config.agents).join(", ")}`);
    log.info("config", `  Telegram bindings: ${config.bindings.length}`);
    if (config.telegramToken) {
      log.info("config", "  Telegram token: configured");
    }
    if (config.discord) {
      log.info("config", `  Discord bindings: ${config.discord.bindings.length}`);
      log.info("config", "  Discord token: configured");
    }
    log.info("config", `  Idle timeout: ${config.sessionDefaults.idleTimeoutMs}ms`);
    log.info("config", `  Max sessions: ${config.sessionDefaults.maxConcurrentSessions}`);
  } catch (e) {
    log.error("config", `Config validation failed: ${(e as Error).message}`);
    process.exit(1);
  }
}
