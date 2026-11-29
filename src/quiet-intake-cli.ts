import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { Api } from "grammy";
import { loadConfig } from "./config.js";
import { readManagedKnowledgeProject } from "./knowledge/update.js";
import { normalizePiModel } from "./pi-rpc-protocol.js";
import { localAgentWorkspaceRoots, validateQuietIntakeStateLocation } from "./quiet-intake-config.js";
import { consumeQuietIntake, quietIntakeProjectContext, type QuietIntakeDigestInput } from "./quiet-intake-digest.js";
import { QuietIntakeSpool, retryQuietIntakeLock } from "./quiet-intake-spool.js";
import type { AgentConfig } from "./types.js";
import type { ResolvedWorkspaceContract } from "./workspace-contract.js";

function runQuietIntakePi(
  agent: AgentConfig,
  cwd: string,
  input?: QuietIntakeDigestInput,
  env: NodeJS.ProcessEnv = process.env,
  timeout = input === undefined ? 15_000 : 120_000,
): string {
  const child = spawnSync(process.execPath, [fileURLToPath(new URL("./quiet-intake-pi.js", import.meta.url))], {
    cwd,
    env: {
      HOME: env.HOME || homedir(), PATH: env.PATH,
      PI_CODING_AGENT_DIR: env.PI_CODING_AGENT_DIR,
      PI_OFFLINE: "1", PI_TELEMETRY: "0", PI_SKIP_VERSION_CHECK: "1",
    },
    input: JSON.stringify({ model: normalizePiModel(agent.model), thinking: agent.thinking ?? "off", input }),
    encoding: "utf8", stdio: ["pipe", "pipe", "ignore"],
    timeout, maxBuffer: 12 * 1024, killSignal: "SIGKILL",
  });
  if (child.error || child.status !== 0) throw new Error("Isolated digest Pi failed");
  return child.stdout;
}

export async function hasQuietIntakeTelegramCapability(
  api: Pick<Api, "getMe" | "getChat" | "getChatMember">,
  chatId: number,
): Promise<boolean> {
  const signal = AbortSignal.timeout(8000) as Parameters<Api["getMe"]>[0];
  const [me, chat] = await Promise.all([api.getMe(signal), api.getChat(chatId, signal)]);
  if (chat.type !== "group" && chat.type !== "supergroup") return false;
  const membership = await api.getChatMember(chatId, me.id, signal);
  if (membership.status === "creator" || membership.status === "administrator") return true;
  return me.can_read_all_group_messages === true && (membership.status === "member"
    || (membership.status === "restricted" && membership.is_member));
}

export async function runQuietIntakeCommand(
  action: "status" | "preflight" | "consume",
  contract: ResolvedWorkspaceContract,
  output: (value: string) => void,
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  let stage = "config";
  const publish = (data: object) => output(JSON.stringify(data) + "\n");
  try {
    const paths = contract.paths;
    const config = loadConfig(paths.configPath, {
      resolveSecrets: action === "preflight" ? "telegram-only" : false,
      workspaceRoot: paths.controlWorkspaceRoot, instanceConfigPath: paths.instanceConfigPath,
    });
    const settings = config.quietIntake;
    if (!settings) {
      publish({ configured: false });
      return action === "preflight" ? 1 : 0;
    }
    stage = "state";
    const configuredAgent = config.agents[settings.agentId];
    const agent = { ...configuredAgent, workspaceCwd: realpathSync(configuredAgent.workspaceCwd) };
    validateQuietIntakeStateLocation(settings, [paths.packageRoot, paths.controlWorkspaceRoot, ...localAgentWorkspaceRoots(config.agents)]);
    const spool = new QuietIntakeSpool(settings, agent);
    if (action === "status") {
      publish({ configured: true, ...await retryQuietIntakeLock(() => spool.status()) });
      return 0;
    }
    if (action === "preflight") {
      stage = "target";
      quietIntakeProjectContext(readManagedKnowledgeProject(agent.workspaceCwd, settings.projectPage));
      stage = "state";
      const status = await retryQuietIntakeLock(() => spool.status());
      stage = "telegram";
      if (!config.telegramToken ||
        !await hasQuietIntakeTelegramCapability(new Api(config.telegramToken), settings.chatId)) {
        throw new Error("Ordinary group messages unavailable");
      }
      stage = "model";
      runQuietIntakePi(agent, settings.stateDir, undefined, env);
      publish({ configured: true, ready: true, ...status });
      return 0;
    }
    const deadline = Date.now() + 120_000;
    const result = await consumeQuietIntake(spool, agent.workspaceCwd, async input => {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error("Quiet intake model time budget exhausted");
      return runQuietIntakePi(agent, settings.stateDir, input, env, remaining);
    }, true);
    const ok = result.ok && Object.values(result.losses).every(count => count === 0);
    publish({ configured: true, ...result, ok });
    return ok ? 0 : 1;
  } catch {
    publish({ ok: false, stage });
    return 1;
  }
}
