import { resolveWorkspaceContract } from "./workspace-contract.js";
import { loadConfig } from "./config.js";
import { SessionManager } from "./session-manager.js";
import { CollaborationRouter, collaborationTransport } from "./collaboration.js";
import {
  createTelegramBot,
  BOT_COMMANDS,
  TELEGRAM_ALLOWED_UPDATES,
  type TelegramBotResult,
} from "./telegram-bot.js";
import { createDiscordBot } from "./discord-bot.js";
import { createTelegramBindingReload } from "./telegram-binding-reload.js";
import { log, setLogLevel } from "./logger.js";
import {
  initializeInstanceIdentity,
  MetricsServerBindError,
  startMetricsServer,
  stopMetricsServer,
} from "./metrics.js";
import {
  createTelegramPollingRestartScheduler,
  hasActiveAgentPlatform,
  logTelegramPollingFailure,
  runTelegramSetupInBackground,
  shouldRestartForTelegramFailure,
  startBotWithRetry,
  stopTelegramBot,
  stopTelegramBotInBackground,
  type TelegramPollingRestartScheduler,
} from "./bot-startup.js";
import { createWatchdog, type Watchdog } from "./polling-watchdog.js";
import { restoreThreadCache, saveThreadCache } from "./message-thread-cache.js";
import { restoreMessageIndex, saveMessageIndex } from "./message-content-index.js";
import { setBotUsername } from "./telegram-adapter.js";
import { getVersion } from "./version.js";
import type { Client } from "discord.js";
import type { MessageQueue } from "./message-queue.js";
import type { EchoWatcher } from "./echo-watcher.js";
import { TELEGRAM_LONG_POLL_TIMEOUT_SECONDS } from "./poll-progress.js";
import { MEDIA_BASE } from "./media-store.js";
import {
  acquireRuntimeGuard,
  preflightMediaRoot,
  recordStartupConflict,
  resolveRuntimeIdentity,
  runtimeGuardResources,
  type RuntimeGuard,
  StartupConflictError,
} from "./runtime-guard.js";
import { shutdownServingRuntime } from "./runtime-shutdown.js";
import {
  createRuntimeReadinessMarker,
  publishRuntimeReadinessForBoundTransport,
  type RuntimeReadinessMarker,
} from "./runtime-readiness.js";
import {
  startTriggerInput,
  TriggerInputBindError,
  type TriggerInputServer,
} from "./trigger-input.js";

let activeRuntimeGuard: RuntimeGuard | undefined;
let removeRuntimeExitHook: (() => void) | undefined;
let activeRuntimeReadiness: RuntimeReadinessMarker | undefined;
let removeReadinessExitHook: (() => void) | undefined;

function releaseRuntimeGuard(): boolean {
  removeRuntimeExitHook?.();
  removeRuntimeExitHook = undefined;
  const released = activeRuntimeGuard?.release() ?? true;
  activeRuntimeGuard = undefined;
  return released;
}

function publishRuntimeReadiness(bindingCount: number): void {
  if (!activeRuntimeReadiness) throw new Error("runtime readiness marker is not initialized");
  publishRuntimeReadinessForBoundTransport(activeRuntimeReadiness, bindingCount);
}

function clearRuntimeReadiness(): boolean {
  const cleared = activeRuntimeReadiness?.clear() ?? true;
  removeReadinessExitHook?.();
  removeReadinessExitHook = undefined;
  activeRuntimeReadiness = undefined;
  return cleared;
}

function clearRuntimeReadinessSafely(): void {
  try {
    if (!clearRuntimeReadiness()) {
      log.warn("main", "Runtime readiness ownership changed; leaving marker untouched");
    }
  } catch (error) {
    log.warn("main", "Failed to clear runtime readiness marker; continuing shutdown", error);
  }
}

async function main(): Promise<void> {
  log.info("main", `Bot version: ${getVersion()}`);
  log.info("main", "Loading config...");
  const config = loadConfig();
  if (config.logLevel) {
    setLogLevel(config.logLevel);
  }
  log.info("main", `Config loaded: ${Object.keys(config.agents).length} agents, ${config.bindings.length} Telegram bindings${config.discord ? `, ${config.discord.bindings.length} Discord bindings` : ""}`);

  const identity = resolveRuntimeIdentity();
  initializeInstanceIdentity(identity);
  const mediaRoot = preflightMediaRoot(MEDIA_BASE);
  activeRuntimeGuard = acquireRuntimeGuard({
    resources: runtimeGuardResources(mediaRoot, config.telegramToken),
  });
  removeRuntimeExitHook = activeRuntimeGuard.installProcessExitHook();
  activeRuntimeReadiness = createRuntimeReadinessMarker();
  removeReadinessExitHook = activeRuntimeReadiness.installProcessExitHook();

  // Start Prometheus metrics server if configured
  if (config.metricsPort !== undefined) {
    try {
      await startMetricsServer(config.metricsPort, config.metricsHost);
    } catch (error) {
      if (error instanceof MetricsServerBindError) {
        recordStartupConflict(error.reason);
      }
      throw error;
    }
  }

  // Restore caches from disk (survives restarts)
  restoreThreadCache();
  restoreMessageIndex();

  const loadControlConfig = () => loadConfig(undefined, { resolveSecrets: false });
  const telegramBindingReload = config.telegramToken
    ? createTelegramBindingReload(
      config,
      loadControlConfig,
      () => loadConfig(undefined, { telegramBindingReload: true }),
    )
    : undefined;
  const sessionManager = new SessionManager(loadConfig, undefined, undefined, {
    initialConfig: config,
    telegramBindingReload,
    loadControlConfig,
  });
  log.info("main", "Session manager initialized");

  // Track resources for shutdown
  let telegramBot: TelegramBotResult["bot"] | undefined;
  let telegramPolling: Promise<void> | undefined;
  const messageQueues: MessageQueue[] = [];
  let echoWatcher: EchoWatcher | undefined;
  let triggerInput: TriggerInputServer | undefined;
  let collaborationRouter: CollaborationRouter | undefined;
  sessionManager.setHumanWorkPending(chatId => messageQueues.some(queue =>
    queue.isBusy(chatId) || queue.getPendingCount(chatId) > 0 || queue.getCollectCount(chatId) > 0,
  ));
  let discordClient: Client | undefined;
  let shutdownDiscord: (() => Promise<void>) | undefined;
  let watchdog: Watchdog | undefined;
  let telegramStartupTimeout: ReturnType<typeof setTimeout> | undefined;
  let telegramPollingRestart: TelegramPollingRestartScheduler | undefined;
  let telegramPollingAbortController: AbortController | undefined;

  // Graceful shutdown — registered early so signals during bot startup are handled.
  // Closure captures mutable variables, so shutdown always sees current state.
  const shutdownTimeoutMs = parseInt(process.env.SHUTDOWN_TIMEOUT_MS ?? "", 10) || 60_000;

  let shuttingDown = false;
  let requestedExitCode = 0;
  const shutdown = async (signal: string, exitCode = 0) => {
    requestedExitCode = Math.max(requestedExitCode, exitCode);
    if (shuttingDown) return;
    shuttingDown = true;
    log.info("main", `Received ${signal}, shutting down...`);
    clearRuntimeReadinessSafely();
    if (telegramStartupTimeout) clearTimeout(telegramStartupTimeout);
    telegramPollingRestart?.cancel();
    if (collaborationRouter) await collaborationRouter.stop();
    if (triggerInput) await triggerInput.stop();
    if (echoWatcher) echoWatcher.stop();
    if (watchdog) watchdog.stop();
    const released = await shutdownServingRuntime({
      abortTelegramPolling: () => telegramPollingAbortController?.abort(),
      telegramBot,
      telegramPolling,
      shutdownDiscord,
      messageQueues,
      sessionManager,
      shutdownTimeoutMs,
      persistTransportState: telegramBot
        ? () => {
          saveThreadCache();
          saveMessageIndex();
        }
        : undefined,
      stopMetrics: stopMetricsServer,
      releaseRuntimeGuard,
      onTelegramStopError: () => {
        log.warn("main", "Telegram stopped without confirming the final update offset; continuing shutdown");
      },
      onDiscordStopError: (error) => {
        log.warn("main", "Discord shutdown failed; continuing shutdown", error);
      },
    });
    if (!released) {
      log.warn("main", "Runtime ownership changed before release; leaving claims untouched");
    }
    log.info("main", "All sessions closed. Exiting.");
    process.exit(requestedExitCode);
  };
  const requestShutdown = (signal: string, exitCode = 0) => {
    void shutdown(signal, exitCode).catch((err) => {
      log.error("main", `Shutdown after ${signal} failed:`, err);
      process.exit(1);
    });
  };
  process.on("SIGTERM", () => requestShutdown("SIGTERM"));
  process.on("SIGINT", () => requestShutdown("SIGINT"));

  // Safety net: log fatal process errors, run best-effort shutdown, then let
  // the supervisor restart us. Continuing after these can leave corrupted state.
  process.on("uncaughtException", (error) => {
    log.error("main", "FATAL uncaught exception:", error);
    requestShutdown("uncaughtException", 1);
  });
  process.on("unhandledRejection", (reason) => {
    log.error("main", "FATAL unhandled rejection:", reason);
    requestShutdown("unhandledRejection", 1);
  });

  const transport = collaborationTransport(config);
  if (transport) {
    collaborationRouter = new CollaborationRouter({
      discover: () => sessionManager.collaborationEndpoints(),
      deliver: (message, consumed) => sessionManager.deliverCollaboration(message, consumed),
      topicContext: source => sessionManager.topicContext(source),
      topicApply: (source, request) => sessionManager.topicApply(source, request),
    }, { topicOnly: transport.topicOnly });
    if (await collaborationRouter.start(transport.socketPath)) {
      log.info("main", transport.topicOnly ? "Private-topic router started" : "Same-host collaboration router started");
    } else {
      collaborationRouter = undefined;
      sessionManager.disableTopicTransport();
      log.warn("main", "Private-topic router unavailable; continuing without cosmetic topic edits");
    }
  }

  // Telegram starts before Discord has finished connecting. Polling failures
  // wait for that startup decision so an auxiliary alert transport cannot take
  // down a healthy conversational platform merely because it failed first.
  let finishAgentPlatformStartup!: () => void;
  const agentPlatformStartup = new Promise<void>((resolve) => {
    finishAgentPlatformStartup = resolve;
  });

  // Start Telegram bot if configured
  if (telegramBindingReload) {
    const { getBindings } = telegramBindingReload;
    telegramPollingRestart = createTelegramPollingRestartScheduler();
    let telegramPollingGeneration = 0;
    let telegramFailureHandled = true;
    let startedSuccessfully = false;
    // Mutable reference so onUpdate callback can reach the watchdog
    // (watchdog needs bot.api, which doesn't exist until after createTelegramBot)
    let onUpdateFn: (() => void) | undefined;
    const paths = config.quietIntake ? resolveWorkspaceContract().paths : undefined;
    const { bot, messageQueue, echoWatcher: ew, pollProgress, updateProcessing, topicController, reloadGroupBindings } = createTelegramBot(config, sessionManager, {
      bindingReload: telegramBindingReload,
      quietIntakeStateRoots: paths && [paths.packageRoot, paths.controlWorkspaceRoot],
      loadConfig: loadControlConfig,
      hasOtherActivePlatform: () => !!discordClient?.isReady() && (config.discord?.bindings.length ?? 0) > 0,
      onUpdate: () => onUpdateFn?.(),
      // A failed generation disables this before grammY's final offset
      // confirmation, so cleanup cannot collapse the restart backoff.
      onSuccessfulPoll: () => {
        if (!telegramFailureHandled && !shuttingDown) telegramPollingRestart?.reset();
      },
    });
    sessionManager.setTopicController(topicController);
    telegramBot = bot;
    messageQueues.push(messageQueue);
    if (reloadGroupBindings) process.on("SIGHUP", () => {
      if (shuttingDown || telegramFailureHandled || !startedSuccessfully || !bot.isRunning()) {
        log.warn("main", "Telegram group binding reload skipped because polling is unavailable");
        return;
      }
      try {
        const groupCount = reloadGroupBindings();
        log.info("main", `Telegram group bindings reloaded (${groupCount} group bindings)`);
      } catch (error) {
        log.warn("main", `Telegram group binding reload rejected. Keeping current routes. ${(error as Error).message}`);
      }
    });
    if (config.triggerInput) {
      triggerInput = await startTriggerInput({
        config: config.triggerInput,
        bindings: config.bindings,
        sessionDefaults: config.sessionDefaults,
        api: bot.api,
        messageQueue,
      });
    }

    function handleTelegramPollingFailure(
      generation: number,
      reason: "startup_timeout" | "polling_failed" | "watchdog_restart",
      error?: unknown,
    ): void {
      if (generation !== telegramPollingGeneration || telegramFailureHandled || shuttingDown) return;
      telegramFailureHandled = true;
      if (telegramStartupTimeout) {
        clearTimeout(telegramStartupTimeout);
        telegramStartupTimeout = undefined;
      }
      watchdog?.stop();
      watchdog = undefined;
      onUpdateFn = undefined;

      void agentPlatformStartup.then(async () => {
        if (shuttingDown) return;
        const restartRequired = shouldRestartForTelegramFailure({
          telegramBindingCount: getBindings().length,
          discordStarted: Boolean(discordClient),
          discordBindingCount: config.discord?.bindings.length ?? 0,
        });
        if (restartRequired) {
          logTelegramPollingFailure(
            `Telegram polling unavailable (${reason}) — exiting for restart`,
            error,
          );
          requestShutdown("Telegram polling failure", 1);
          return;
        }

        logTelegramPollingFailure(
          `Telegram polling unavailable (${reason}); keeping the active conversational platform online`,
          error,
        );
        await stopTelegramBot(bot, () => {
          log.warn("main", "Telegram polling cleanup could not confirm the final update offset");
        });
        if (shuttingDown) return;
        const delayMs = telegramPollingRestart?.schedule(startTelegramPolling);
        if (delayMs !== undefined) {
          log.warn("main", `Retrying Telegram polling in ${delayMs}ms`);
        }
      });
    }

    // Echo watcher: drain accumulated files from when bot was down, then start polling
    echoWatcher = ew;
    echoWatcher.drain();
    echoWatcher.start();

    function startTelegramPolling(): void {
      if (shuttingDown) return;
      const generation = ++telegramPollingGeneration;
      telegramFailureHandled = false;
      startedSuccessfully = false;
      const pollingAbortController = new AbortController();
      telegramPollingAbortController = pollingAbortController;

      // A watchdog cannot be reused after it decides to restart, so each
      // supervised polling generation owns a fresh one.
      const cycleWatchdog = createWatchdog({
        pollProgress: () => pollProgress.snapshot(),
        updateProcessing: () => updateProcessing.snapshot(),
        heartbeat: async (signal) => {
          try {
            await bot.api.getMe(signal as Parameters<typeof bot.api.getMe>[0]);
            return true;
          } catch {
            return false;
          }
        },
        exit: () => handleTelegramPollingFailure(generation, "watchdog_restart"),
      });
      watchdog = cycleWatchdog;
      onUpdateFn = () => cycleWatchdog.touch();

      // Set to 120s to accommodate the 409-retry backoff window (~75s worst case).
      telegramStartupTimeout = setTimeout(() => {
        if (!startedSuccessfully) {
          handleTelegramPollingFailure(generation, "startup_timeout");
        }
      }, 120_000);

      log.info("main", "Starting Telegram bot polling...");
      // bot.start() blocks until stopped — run it without awaiting.
      // startBotWithRetry handles 409 Conflict errors (old instance still polling)
      // before the outer supervisor applies its bounded restart backoff.
      telegramPolling = startBotWithRetry(
        () =>
          bot.start({
            timeout: TELEGRAM_LONG_POLL_TIMEOUT_SECONDS,
            allowed_updates: TELEGRAM_ALLOWED_UPDATES,
            onStart: (botInfo) => {
              if (generation !== telegramPollingGeneration || telegramFailureHandled || shuttingDown) {
                stopTelegramBotInBackground(bot, () => {
                  log.warn("main", "Telegram polling cleanup could not confirm the final update offset");
                });
                return;
              }
              startedSuccessfully = true;
              if (telegramStartupTimeout) {
                clearTimeout(telegramStartupTimeout);
                telegramStartupTimeout = undefined;
              }
              setBotUsername(botInfo.username);
              log.info("main", `Telegram bot @${botInfo.username} is running (id: ${botInfo.id})`);
              publishRuntimeReadiness(getBindings().length);
              // No global media wipe on startup: grammY invokes onStart before the
              // first getUpdates, so polling ownership isn't proven yet. A blanket
              // wipe here can clobber files that an overlapping old instance is
              // still serving. Orphans from prior runs are reclaimed via per-session
              // cleanupSessionMediaDir on close and enforceMediaCap eviction.
              cycleWatchdog.start();
              // grammY does not begin getUpdates until onStart returns. Command
              // registration is non-critical and autoRetry may wait indefinitely,
              // so keep it off the polling startup path.
              runTelegramSetupInBackground(
                () => bot.api.setMyCommands(BOT_COMMANDS),
                () => log.info("main", "Bot commands registered with Telegram"),
                (err) => log.error("main", "Failed to register bot commands:", err),
              );
            },
          }),
        { signal: pollingAbortController.signal },
      ).catch((err) => handleTelegramPollingFailure(generation, "polling_failed", err));
    }

    startTelegramPolling();
  }

  // Start Discord bot if configured
  if (config.discord && !shuttingDown) {
    const discordBindingCount = config.discord.bindings.length;
    try {
      const result = await createDiscordBot(config, config.discord, sessionManager, {
        onCreated: (created) => {
          shutdownDiscord = created.shutdown;
          messageQueues.push(created.messageQueue);
        },
        onReady: (ready) => {
          discordClient = ready.client;
          log.info("main", "Discord bot started");
          publishRuntimeReadiness(discordBindingCount);
        },
      });
      if (shuttingDown) {
        finishAgentPlatformStartup();
        return;
      }
      discordClient ??= result.client;
    } catch (err) {
      if (!shuttingDown) log.error("main", "Failed to start Discord bot:", err);
    }
  }

  // Require at least one started transport with a conversational binding.
  if (!hasActiveAgentPlatform({
    telegramStarted: Boolean(telegramBot),
    telegramBindingCount: telegramBindingReload?.getBindings().length ?? 0,
    discordStarted: Boolean(discordClient),
    discordBindingCount: config.discord?.bindings.length ?? 0,
  })) {
    log.error("main", "No bots started — exiting");
    await shutdown("startup failure", 1);
    return;
  }
  finishAgentPlatformStartup();
}

main().catch(async (err) => {
  await stopMetricsServer();
  clearRuntimeReadinessSafely();
  releaseRuntimeGuard();
  if (err instanceof TriggerInputBindError) {
    log.error("main", "Trigger input address is in use");
  } else if (!(err instanceof StartupConflictError) && !(err instanceof MetricsServerBindError)) {
    log.error("main", "Fatal error:", err);
  }
  process.exit(1);
});
