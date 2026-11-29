import { existsSync, lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { parseManagedKnowledgePagePath } from "./knowledge/update.js";
import { resolveBinding } from "./telegram-binding.js";
import type { AgentConfig, BotConfig, TelegramBinding } from "./types.js";

export interface QuietIntakeConfig {
  chatId: number;
  agentId: string;
  activationSecond: number;
  stateDir: string;
  projectPage: string;
}

export function validateQuietIntakeBindings(
  settings: QuietIntakeConfig,
  bindings: TelegramBinding[],
  defaultRequireMention: boolean,
): void {
  const routes = bindings.filter(binding => binding.chatId === settings.chatId);
  const wide = routes.filter(binding => binding.topicId === undefined);
  const topicIds = routes.flatMap(binding =>
    binding.topicId === undefined ? (binding.topics ?? []).map(topic => topic.topicId) : [binding.topicId]);
  if (wide.length !== 1 || new Set(topicIds).size !== topicIds.length || routes.some(route => route.kind !== "group")) {
    throw new Error("quietIntake requires one existing chat-wide Telegram group binding with unambiguous topic routes");
  }
  for (const topicId of [undefined, ...topicIds]) {
    const route = resolveBinding(settings.chatId, routes, topicId);
    if (route?.agentId !== settings.agentId || !(route.requireMention ?? defaultRequireMention)) {
      throw new Error("quietIntake requires its intended agent and effective mention policy on the group and every topic");
    }
  }
}

export function validateQuietIntake(
  input: unknown,
  config: Pick<BotConfig, "agents" | "bindings" | "sessionDefaults">,
): QuietIntakeConfig | undefined {
  if (input === undefined || input === false) return undefined;
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("quietIntake must be false or an explicit configuration object");
  }
  const raw = input as Record<string, unknown>;
  if (Object.keys(raw).some(key => !["chatId", "agentId", "activationUtc", "stateDir", "projectPage"].includes(key))
    || typeof raw.chatId !== "number" || !Number.isSafeInteger(raw.chatId) || raw.chatId >= 0
    || typeof raw.agentId !== "string" || !Object.hasOwn(config.agents, raw.agentId)
    || config.agents[raw.agentId].workerRuntime) {
    throw new Error("quietIntake requires a Telegram group and an existing local destination agent");
  }
  const cutoff = typeof raw.activationUtc === "string" ? Date.parse(raw.activationUtc) : NaN;
  if (!Number.isFinite(cutoff) || new Date(cutoff).toISOString().replace(".000Z", "Z") !== raw.activationUtc) {
    throw new Error("quietIntake.activationUtc must be an explicit UTC timestamp at whole-second precision");
  }
  const page = parseManagedKnowledgePagePath(raw.projectPage);
  if (!("type" in page) || page.type !== "project" || page.relPath !== raw.projectPage) {
    throw new Error("quietIntake.projectPage must be a canonical path to a managed Knowledge project");
  }
  if (typeof raw.stateDir !== "string" || !isAbsolute(raw.stateDir) || resolve(raw.stateDir) !== raw.stateDir) {
    throw new Error("quietIntake.stateDir must be an absolute, normalized runtime directory");
  }
  const settings = {
    chatId: raw.chatId, agentId: raw.agentId, activationSecond: cutoff / 1000,
    stateDir: raw.stateDir, projectPage: page.relPath,
  };
  validateQuietIntakeBindings(settings, config.bindings, config.sessionDefaults.requireMention);
  return settings;
}

/** Resolve the parent even before creation, so an alias into a workspace cannot pass. */
export function validateQuietIntakeStateLocation(settings: QuietIntakeConfig, roots: readonly string[]): void {
  const parent = realpathSync(dirname(settings.stateDir));
  const state = resolve(parent, basename(settings.stateDir));
  try {
    const stat = lstatSync(settings.stateDir);
    if (!stat.isDirectory() || (stat.mode & 0o777) !== 0o700 || stat.uid !== process.getuid?.()) {
      throw new Error("quietIntake requires a user-owned 0700 runtime directory");
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  for (const root of roots) {
    const realRoot = realpathSync(root);
    const inside = (rel: string) => !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
    if (inside(relative(realRoot, state)) || inside(relative(state, realRoot))) {
      throw new Error("quietIntake runtime state must be outside package, control and agent workspaces");
    }
  }
  for (let entry = state; ; entry = dirname(entry)) {
    if (existsSync(resolve(entry, ".git"))) throw new Error("quietIntake runtime state must be outside repositories");
    if (entry === dirname(entry)) break;
  }
}

export function localAgentWorkspaceRoots(agents: BotConfig["agents"]): string[] {
  return Object.values(agents).filter(agent => !agent.workerRuntime).map(agent => agent.workspaceCwd);
}

export function quietIntakeScope(settings: QuietIntakeConfig, agent: AgentConfig): string {
  return JSON.stringify([settings.chatId, settings.activationSecond, settings.agentId, agent.workspaceCwd, settings.projectPage]);
}
