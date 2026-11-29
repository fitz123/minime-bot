import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { stringify } from "yaml";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { Update } from "grammy/types";
import { ActiveDraftCoordinator } from "../active-draft-coordinator.js";
import { acquireRuntimeGuard, inspectProcessStartToken } from "../runtime-guard.js";
import { lookupMessage } from "../message-content-index.js";
import { formatKnowledgePage, readManagedKnowledgeProject } from "../knowledge/update.js";
import { generateKnowledgeV2Schema } from "../knowledge/layout.js";
import { loadConfig } from "../config.js";
import { createTelegramBindingReload } from "../telegram-binding-reload.js";
import { runCliAsync } from "../cli.js";
import { hasQuietIntakeTelegramCapability } from "../quiet-intake-cli.js";
import { consumeQuietIntake, quietIntakeProjectContext } from "../quiet-intake-digest.js";
import { QuietIntakeSpool, QUIET_INTAKE_TTL_SECONDS } from "../quiet-intake-spool.js";
import { createTelegramBot } from "../telegram-bot.js";
import type { SessionManager } from "../session-manager.js";
import type { BotConfig, StreamLine } from "../types.js";

const group = -7;
const projectPage = "wiki/pages/project/fixture.md";
const botUser = { id: 90, is_bot: true, first_name: "Fixture", username: "fixture_bot" } as const;

test("real grammY routing to a private spool and managed project write", async t => {
  const root = mkdtempSync(join(tmpdir(), "quiet-intake-e2e-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, "agent");
  const pagePath = join(workspace, projectPage);
  mkdirSync(dirname(pagePath), { recursive: true });
  writeFileSync(join(workspace, "wiki/schema.md"), generateKnowledgeV2Schema());
  writeFileSync(join(workspace, "wiki/index.md"), "# Index\n");
  const original = formatKnowledgePage({ name: "Fixture", description: "Synthetic project.", type: "project" }, "# Fixture\n\nExisting plan.\n");
  writeFileSync(pagePath, original, { mode: 0o600 });

  const now = Math.floor(Date.now() / 1000);
  const config: BotConfig = {
    telegramToken: "test:fixture", whisperModelPath: "/tmp/fixture-model",
    agents: { main: { id: "main", workspaceCwd: workspace, model: "openai-codex/fixture" } },
    bindings: [{ chatId: group, kind: "group", agentId: "main" }, { chatId: -8, kind: "group", agentId: "main" }],
    sessionDefaults: { idleTimeoutMs: 60000, maxConcurrentSessions: 2, maxMessageAgeMs: 600000, maxMediaBytes: 1024, requireMention: true },
    quietIntake: { chatId: group, agentId: "main", projectPage, stateDir: join(root, "spool"), activationSecond: now - 30 },
  };
  const settings = config.quietIntake!;
  const spool = new QuietIntakeSpool(settings, config.agents.main, () => now);
  const calls: string[] = [];
  const manager = {
    holdHumanInput() { calls.push("hold"); return () => {}; },
    isWorkerLane: () => false,
    getActive: () => undefined,
    getOrCreateSession: async () => { calls.push("open"); return {}; },
    deliverPendingRecoveryNotice: async () => false,
    async *sendSessionMessage(_key: string, _agent: string, text: string): AsyncGenerator<StreamLine> {
      if (text.includes("addressed")) calls.push("addressed");
      if (text.includes("A direct rich reply.")) calls.push("reply");
      yield { type: "result", result: "NO_REPLY" } as StreamLine;
    },
  } as unknown as SessionManager;
  const drafts = new ActiveDraftCoordinator();
  t.mock.method(drafts, "suspend", () => calls.push("draft"));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { bot, messageQueue } = createTelegramBot(config, manager, { draftCoordinator: drafts });
  t.after(() => messageQueue.clearAll());
  bot.botInfo = botUser as typeof bot.botInfo;
  bot.api.config.use(async (_prev, method) => {
    calls.push(method);
    return { ok: true, result: { message_id: 2 } } as never;
  });

  const message = (id: number, extra: Record<string, unknown>, chatId = group) => ({
    message_id: id, date: now, chat: { id: chatId, type: "supergroup" },
    from: { id: 1, is_bot: false, first_name: "Fixture" }, ...extra,
  });
  const deliver = (id: number, extra: Record<string, unknown>, chatId = group) =>
    bot.handleUpdate({ update_id: id, message: message(id, extra, chatId) } as Update);
  await deliver(1, { caption: "Node.js calibration reached 95% accuracy … ✅. Cost was $5/day.", photo: [{ file_id: "fixture-photo" }] });
  await deliver(1, { text: "Changed redelivery." });
  await deliver(2, { text: "Cutoff", date: now - 30 });
  await deliver(3, { rich_message: { blocks: [{ type: "photo", photo: [{ file_id: "fixture-photo" }] }] } });
  await deliver(4, { text: "Unidentified", sender_chat: { id: group } });
  await deliver(5, { text: "Auto forward", is_automatic_forward: true });
  await deliver(6, { text: "Bot source", from: botUser });
  await bot.handleUpdate({ update_id: 7, edited_message: message(1, { text: "Edited" }) } as Update);
  assert.equal(calls.length, 0);
  assert.equal(lookupMessage(group, 1), undefined);
  await deliver(60, { rich_message: { blocks: null } });
  assert.equal(calls.length, 0);
  assert.equal(spool.status().losses.error, 1);
  await deliver(8, { text: "Different chat" }, -8);
  assert.deepEqual(calls.splice(0), ["hold", "draft"]);
  await deliver(9, { text: "addressed @fixture_bot" });
  await deliver(10, { rich_message: { blocks: [{ type: "paragraph", text: "A direct rich reply." }] },
    reply_to_message: message(120, { from: botUser, text: "Do not copy parent" }) });
  await deliver(11, { text: "/start", entities: [{ type: "bot_command", offset: 0, length: 6 }] });
  await deliver(20, { text: "/fixture", entities: [{ type: "bot_command", offset: 0, length: 8 }] });
  await deliver(21, { text: "/fixture A calibration note.", entities: [{ type: "bot_command", offset: 0, length: 8 }] });
  await deliver(22, { text: "Spoiler marker", entities: [{ type: "spoiler", offset: 0, length: 14 }] });
  await deliver(23, { text: "password: marker\nA safe sample.\n    Hidden indentation." });
  const phone = "+44 7700 900123";
  const phoneSource = `📞 Calibration is booked for 2026-12-05. Reach me at ${phone}.`;
  await deliver(24, { text: phoneSource, entities: [{ type: "phone_number", offset: phoneSource.indexOf(phone), length: phone.length }] });
  await deliver(25, { text: "```\nOnly legacy filtered code.\n```" });
  assert.equal(spool.status().pending, 7);
  assert.ok(spool.snapshot().some(record => record.text.includes("2026-12-05")));
  assert.ok(spool.snapshot().every(record => !record.text.includes(phone) && !record.text.includes("password: marker")));
  assert.equal(calls.filter(call => call === "sendMessage").length, 1);
  t.mock.timers.tick(5000);
  for (let i = 0; i < 10; i++) await new Promise<void>(resolve => setImmediate(resolve));
  assert.ok(calls.includes("addressed"));
  assert.ok(calls.includes("reply"));
  assert.equal(calls.includes("getFile"), false);

  assert.equal(statSync(settings.stateDir).mode & 0o777, 0o700);
  for (const name of readdirSync(settings.stateDir).filter(name => name.endsWith(".json"))) {
    assert.equal(statSync(join(settings.stateDir, name)).mode & 0o777, 0o600);
  }
  const beforeCommit = spool.snapshot().map(record => [record.id, readFileSync(join(settings.stateDir, record.id + ".json"))] as const);
  const concurrent = await consumeQuietIntake(spool, workspace, async input => {
    const ongoing = consumeQuietIntake(spool, workspace, async () => assert.fail("second digest used Pi"));
    assert.equal((await ongoing).stage, "spool");
    writeFileSync(pagePath, original + "\nConcurrent edit.\n");
    return JSON.stringify({ facts: [{ kind: "confirmed", text: "Instrument calibration is complete.", sources: [input.messages[0].id] }] });
  });
  assert.equal(concurrent.stage, "write");
  assert.equal(readFileSync(pagePath, "utf8"), original + "\nConcurrent edit.\n");
  assert.equal(spool.status().pending, 7);
  const applied = await consumeQuietIntake(spool, workspace, async input => {
    assert.match(input.projectContext, /Existing plan/);
    assert.deepEqual(input.messages.slice(0, 5).map(item => item.text), [
      "Node.js calibration reached 95% accuracy … ✅. Cost was $5/day.", "addressed", "A direct rich reply.", "A calibration note.", "A safe sample.",
    ]);
    assert.equal(input.messages.length, 6);
    assert.match(input.messages[5].text, /2026-12-05/);
    assert.doesNotMatch(JSON.stringify(input), /7700|legacy filtered code|password/);
    const sources = [input.messages[0].id];
    return JSON.stringify({ facts: [
      { kind: "confirmed", text: "Instrument calibration is complete.", sources },
      { kind: "confirmed", text: "Open beta starts in March.", sources },
      { kind: "plan", text: "The team will address the login bug first.", sources },
      { kind: "confirmed", text: "Pilot reached 95% accuracy.", sources },
      { kind: "confirmed", text: "Passed.", sources },
      { kind: "confirmed", text: "Passed.", sources },
      { kind: "confirmed", text: "Unsafe https://example.test", sources },
      { kind: "confirmed", text: "Mismatched source.", sources: ["fixture"] },
    ] });
  });
  assert.equal(applied.stage, "committed");
  assert.equal(applied.losses.error, 1);
  assert.equal(applied.losses.rejected, 3);
  assert.equal(spool.status().lastReportedLosses.error, 1);
  const updated = readFileSync(pagePath, "utf8");
  assert.ok(updated.startsWith(original + "\nConcurrent edit.\n"));
  assert.equal(statSync(pagePath).mode & 0o777, 0o600);
  assert.match(updated, /Instrument calibration is complete/);
  assert.match(updated, /Open beta starts in March/);
  assert.match(updated, /address the login bug first/);
  assert.match(updated, /95% accuracy/);
  assert.equal(updated.match(/Passed\./g)?.length, 1);
  assert.doesNotMatch(updated, /example.test|Mismatched source/);
  assert.match(readFileSync(join(workspace, "wiki/log.md"), "utf8"), /update wiki\/pages\/project\/fixture\.md/);
  assert.equal(spool.status().pending, 0);
  await deliver(1, { text: "Late redelivery" });
  assert.equal(spool.status().pending, 0);
  for (const [id, bytes] of beforeCommit) writeFileSync(join(settings.stateDir, id + ".json"), bytes);
  const replay = await consumeQuietIntake(spool, workspace, async () => assert.fail("receipt must prevent replay"));
  assert.equal(replay.processed, 7);
  assert.equal(readFileSync(pagePath, "utf8"), updated);
  await deliver(13, { text: "Already known calibration." });
  const noFacts = await consumeQuietIntake(spool, workspace, async input => {
    assert.match(input.projectContext, /Instrument calibration is complete/);
    assert.doesNotMatch(input.projectContext, /minime-quiet-intake|Telegram/);
    return '{"facts":[]}';
  });
  assert.equal(noFacts.stage, "no-facts");
  assert.equal(spool.status().pending, 0);
  assert.equal(readFileSync(pagePath, "utf8"), updated);

  await deliver(12, { text: "Expires", date: now - 15 });
  const later = new QuietIntakeSpool(settings, config.agents.main, () => now + QUIET_INTAKE_TTL_SECONDS);
  const expiry = await consumeQuietIntake(later, workspace, async () => assert.fail("expired input must stay out of Pi"));
  assert.equal(expiry.stage, "empty");
  assert.equal(expiry.losses.expired, 1);
  assert.equal(spool.status().lastReportedLosses.expired, 1);
  assert.equal(spool.status().pending, 0);
});

test("actual merged config disables every overlay and validates the effective group on reload", async t => {
  const root = mkdtempSync(join(tmpdir(), "quiet-intake-config-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const control = join(root, "control");
  const helperWorkspace = join(root, "helper");
  mkdirSync(control);
  mkdirSync(helperWorkspace);
  const configPath = join(control, "config.yaml");
  const overlay = join(root, "instance.yaml");
  const settings = {
    chatId: group, agentId: "main", projectPage, stateDir: join(root, "state"),
    activationUtc: "2026-10-01T00:00:00Z",
  };
  const binding = { chatId: group, kind: "group", agentId: "main", requireMention: true };
  const base = {
    telegramTokenEnv: "FIXTURE_TELEGRAM_TOKEN",
    agents: { main: { workspaceCwd: join(root, "agent"), model: "gpt-5.5" } },
    bindings: [binding],
    quietIntake: settings,
  };
  const options = { resolveSecrets: false, workspaceRoot: control };
  const read = () => loadConfig(configPath, options);
  writeFileSync(configPath, stringify(base));
  const config = read();
  assert.equal(config.quietIntake?.activationSecond, Date.parse(settings.activationUtc) / 1000);
  writeFileSync(overlay, stringify({ quietIntake: { ...settings, chatId: -80 } }));
  assert.equal(loadConfig(configPath, { ...options, instanceConfigPath: overlay }).quietIntake, undefined);
  writeFileSync(overlay, "{}");
  assert.equal(loadConfig(configPath, { ...options, instanceConfigPath: overlay }).quietIntake, undefined);
  writeFileSync(configPath, stringify({ ...base, bindings: [{ ...binding, topics: [{ topicId: 1, requireMention: false }] }] }));
  assert.throws(read, /effective mention/);
  writeFileSync(configPath, stringify({ ...base, bindings: [{ ...binding, topicId: 1 }] }));
  assert.throws(read, /chat-wide/);
  writeFileSync(configPath, stringify({ ...base, quietIntake: { ...settings, activationUtc: "2026-10-01T00:00:00+00:00" } }));
  assert.throws(read, /explicit UTC/);
  writeFileSync(configPath, stringify({ ...base, quietIntake: false }));
  assert.throws(() => createTelegramBindingReload(config, read, read).reload(() => {}), /restart/);
  const output: string[] = [];
  assert.equal(await runCliAsync(["quiet-intake", "status", "--workspace", control], {
    env: { MINIME_INSTANCE_CONFIG_PATH: overlay }, stdout: line => output.push(line),
  }), 0);
  assert.deepEqual(output.map(line => JSON.parse(line)), [{ configured: false }]);

  mkdirSync(base.agents.main.workspaceCwd);
  writeFileSync(configPath, stringify({
    ...base, agents: { ...base.agents, helper: { workspaceCwd: helperWorkspace, model: "gpt-5.5" } },
    quietIntake: { ...settings, stateDir: join(helperWorkspace, "state") },
  }));
  output.length = 0;
  assert.equal(await runCliAsync(["quiet-intake", "status", "--workspace", control], {
    env: {}, stdout: line => output.push(line),
  }), 1);
  assert.deepEqual(output.map(line => JSON.parse(line)), [{ ok: false, stage: "state" }]);
});

test("pinned Pi sends a real isolated prompt through its subscription transport", t => {
  const root = mkdtempSync(join(tmpdir(), "quiet-intake-pi-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const profile = join(root, "profile");
  const workspace = join(root, "workspace");
  mkdirSync(profile, { mode: 0o700 });
  mkdirSync(workspace);
  const authFile = join(profile, "auth.json");
  const payload = Buffer.from(JSON.stringify({
    "https://api.openai.com/auth": { chatgpt_account_id: "fixture-account" },
  })).toString("base64url");
  writeFileSync(authFile, JSON.stringify({
    "openai-codex": { type: "oauth", access: `fixture.${payload}.fixture`, refresh: "fixture", expires: Date.now() + 3600_000 },
  }), { mode: 0o600 });
  writeFileSync(join(workspace, "AGENTS.md"), "ISOLATION_MARKER_CONTEXT");
  writeFileSync(join(profile, "APPEND_SYSTEM.md"), "ISOLATION_MARKER_APPEND_SYSTEM");
  const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
  const request = JSON.stringify({ model: "openai-codex/gpt-5.5", thinking: "off",
    input: { projectContext: "Synthetic instrument.", messages: [{ id: "fixture", date: 1, text: "Calibration succeeded." }] } });
  const run = () => spawnSync(process.execPath, [
    "--import", here("./fixtures/quiet-intake-pi-transport.mjs"),
    "--import", import.meta.resolve("tsx"), here("../quiet-intake-pi.ts"),
  ], {
    cwd: workspace, env: { HOME: root, PI_CODING_AGENT_DIR: profile, PI_OFFLINE: "1" },
    encoding: "utf8", input: request, timeout: 15_000,
  });
  const completed = run();
  assert.equal(completed.status, 0, completed.stderr);
  assert.deepEqual(JSON.parse(completed.stdout), {
    facts: [{ kind: "confirmed", text: "Calibration is complete.", sources: ["fixture"] }],
  });
  assert.deepEqual(readdirSync(profile).sort(), ["APPEND_SYSTEM.md", "auth.json"]);
  assert.deepEqual(readdirSync(workspace), ["AGENTS.md"]);
  writeFileSync(authFile, JSON.stringify({ "openai-codex": { type: "api_key", key: "fixture" } }));
  const rejected = run();
  assert.equal(rejected.status, 1);
  assert.equal(rejected.stdout, "");
});

test("read-only Telegram preflight requires a group and local membership with ordinary-message capability", async () => {
  const api = (type: string, status: string, enabled: boolean) => ({
    getMe: async () => ({ ...botUser, can_read_all_group_messages: enabled }),
    getChat: async (id: number) => { assert.equal(id, group); return { id, type }; },
    getChatMember: async (id: number, botId: number) => {
      assert.equal(id, group);
      assert.equal(botId, botUser.id);
      return { status };
    },
  }) as unknown as Parameters<typeof hasQuietIntakeTelegramCapability>[0];
  assert.equal(await hasQuietIntakeTelegramCapability(api("supergroup", "member", true), group), true);
  assert.equal(await hasQuietIntakeTelegramCapability(api("group", "administrator", false), group), true);
  assert.equal(await hasQuietIntakeTelegramCapability(api("group", "left", true), group), false);
  assert.equal(await hasQuietIntakeTelegramCapability(api("group", "member", false), group), false);
  assert.equal(await hasQuietIntakeTelegramCapability(api("channel", "administrator", true), group), false);
});

test("poll readiness and capture counts only describe the configured scope", async t => {
  const root = mkdtempSync(join(tmpdir(), "quiet-intake-poll-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const chat = { id: group, type: "group", title: "Fixture" } as const;
  const now = Math.floor(Date.now() / 1000);
  const agent = { id: "main", workspaceCwd: join(root, "workspace"), model: "gpt-5.5" };
  mkdirSync(agent.workspaceCwd);
  const settings = { chatId: group, agentId: agent.id, stateDir: join(root, "state"), projectPage, activationSecond: now - 1 };
  const config: BotConfig = {
    telegramToken: "fixture:bot", agents: { main: agent },
    bindings: [{ chatId: group, agentId: "main", kind: "group" }],
    quietIntake: settings, whisperModelPath: "/tmp/fixture-model",
    sessionDefaults: { idleTimeoutMs: 60000, maxConcurrentSessions: 1, maxMessageAgeMs: 600000, maxMediaBytes: 1024, requireMention: true },
  };
  const spool = new QuietIntakeSpool(settings, agent);
  const { bot, pollProgress } = createTelegramBot(config, {} as SessionManager);
  bot.botInfo = botUser as typeof bot.botInfo;
  let pollingRequests = 0;
  // Keep the actual progress transformer in front of the synthetic transport.
  bot.api.config.use((_next, method, payload, signal) => pollProgress.transformer(async () => {
    if (method === "deleteWebhook") {
      assert.equal((payload as { drop_pending_updates?: boolean }).drop_pending_updates, undefined);
      return { ok: true, result: true } as never;
    }
    assert.equal(method, "getUpdates");
    if (pollingRequests++ === 0) {
      return { ok: true, result: [{ update_id: 75, message: {
        message_id: 75, chat, date: now, from: { id: 1, is_bot: false, first_name: "Fixture" }, text: "Quiet pending delivery.",
      } }] } as never;
    }
    if (bot.isRunning()) await bot.stop();
    return { ok: true, result: [] } as never;
  }, method, payload, signal));
  assert.equal(spool.status().pollObserved, false);
  await bot.start();
  const status = spool.status();
  assert.equal(status.pollObserved, true);
  assert.equal(status.pollingProcessAlive, inspectProcessStartToken(process.pid) !== undefined);
  assert.equal(status.pending, 1);
  assert.equal(new QuietIntakeSpool({ ...settings, activationSecond: now }, agent).status().pollObserved, false);
  const lock = acquireRuntimeGuard({
    lockRoot: settings.stateDir, resources: [{ kind: "quiet-intake-state", value: settings.stateDir }],
  });
  const capture = spool.capture(100, now, "Accepted under contention.");
  try { await delay(25); } finally { lock.release(); }
  await capture;
  const laterModel = new QuietIntakeSpool(settings, { ...agent, model: "another-model", thinking: "low" });
  assert.ok(laterModel.snapshot().some(record => record.text === "Accepted under contention."));
  for (let id = 101; id <= 148; id++) await spool.capture(id, now, "Synthetic sample.");
  await spool.capture(149, now, "z".repeat(2401));
  assert.equal(spool.status().pending, 48);
  assert.equal(spool.status().losses.rejected, 3);
  const newScope = new QuietIntakeSpool({ ...settings, projectPage: "wiki/pages/project/other.md" }, agent);
  assert.equal(newScope.status().pending, 0);
  await newScope.capture(150, now, "New scope sample.");
  assert.equal(newScope.status().pending, 1);
  const example = JSON.parse(readFileSync(join(settings.stateDir, spool.snapshot()[0].id + ".json"), "utf8"));
  for (let i = 0; i < 143; i++) {
    writeFileSync(join(settings.stateDir, i.toString(16).padStart(64, "0") + ".json"),
      JSON.stringify({ scope: example.scope, date: now }), { mode: 0o600 });
  }
  await newScope.capture(151, now, "New scope reclaims a receipt.");
  assert.equal(newScope.status().pending, 2);
  assert.equal(readdirSync(settings.stateDir).filter(name => /^[a-f0-9]{64}\.json$/.test(name)).length, 192);
  writeFileSync(join(settings.stateDir, "poll.json"), JSON.stringify({ scope: example.scope, pid: process.pid, start: "stale" }));
  assert.equal(spool.status().pollObserved, true);
  assert.equal(spool.pollMatches(), false);
});

test("project context bounds a growing page and excludes code and sensitive sections", () => {
  const page: ReturnType<typeof readManagedKnowledgeProject> = {
    bytes: Buffer.alloc(0),
    frontmatter: { name: "Fixture", description: "Calibration project.", type: "project" },
    body: [
      "Distant history.",
      ...Array.from({ length: 800 }, (_, i) => `An earlier measurement of the fixture was recorded at station ${i}.`),
      "## Confidential appendix", "Sensitive broader prose.", "### Nested personnel", "Sensitive nested prose.",
      "## Project facts", "Most recent approved fact.",
      "    ```", "    Indented literal fence marker.", "", "```", "Real fenced marker after indented code.", "```",
      "   ````python", "Fenced code marker one.", "```", "Fenced code marker two.",
      "    ````", "Marker after indented false closer.", "> ````", "Marker after quoted false closer.", "````",
      "   ~~~", "Fenced code marker three.", "~~~",
      "- ```", "Nested fenced marker.", "  ```",
      "    Indented code marker.", "\tTabbed code marker.", "<pre>", "HTML code marker.", "</pre>",
      "Password is a synthetic marker.", "**Password**: structural marker.",
      "Inline sample ``inline code marker`` was omitted.", "New fact after the code.",
    ].join("\n"),
  };
  const context = quietIntakeProjectContext(page);
  assert.ok(Buffer.byteLength(context) <= 24 * 1024);
  assert.match(context, /Most recent approved fact/);
  assert.match(context, /New fact after the code/);
  assert.deepEqual(context.split("\n").filter(line => /Distant history|Sensitive|marker|Confidential/i.test(line)), []);
});

test("a bounded oldest-first digest isolates overflow and preserves unprocessed records", async t => {
  const root = mkdtempSync(join(tmpdir(), "quiet-intake-chunk-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, "agent");
  const pagePath = join(workspace, projectPage);
  mkdirSync(dirname(pagePath), { recursive: true });
  writeFileSync(join(workspace, "wiki/schema.md"), generateKnowledgeV2Schema());
  writeFileSync(join(workspace, "wiki/index.md"), "# Index\n");
  writeFileSync(pagePath, formatKnowledgePage({ name: "Fixture", description: "Synthetic project.", type: "project" }, "# Fixture\n"));
  const now = Math.floor(Date.now() / 1000);
  const spool = new QuietIntakeSpool({
    chatId: group, agentId: "main", projectPage, stateDir: join(root, "spool"), activationSecond: now - 1,
  }, { id: "main", workspaceCwd: workspace, model: "fixture" }, () => now);
  for (let i = 1; i <= 12; i++) await spool.capture(i, now, `Sample ${i}.`);

  const calls: number[][] = [];
  const first = await consumeQuietIntake(spool, workspace, async ({ messages }) => {
    const numbers = messages.map(record => Number(record.text.match(/\d+/)?.[0]));
    calls.push(numbers);
    if (numbers.length > 1) return numbers.length === 8 ? JSON.stringify({ facts: Array(12).fill({}) }) : '{"overflow":true}';
    if (numbers[0] === 1) return '{"overflow":true}';
    if (numbers[0] === 2) return 'Malformed result';
    return JSON.stringify({ facts: [{ kind: "confirmed", text: `Sample ${numbers[0]} passed.`, sources: [messages[0].id] }] });
  });
  assert.deepEqual(calls.slice(0, 4).map(call => call.length), [8, 4, 2, 1]);
  assert.equal(calls.length, 10);
  assert.equal(first.stage, "coverage");
  assert.equal(first.processed, 7);
  assert.equal(first.losses.rejected, 2);
  assert.equal(spool.status().pending, 5);
  const second = await consumeQuietIntake(spool, workspace, async ({ messages }) => {
    assert.deepEqual(messages.map(record => record.text), [8, 9, 10, 11, 12].map(i => `Sample ${i}.`));
    return '{"facts":[]}';
  });
  assert.equal(second.stage, "no-facts");
  assert.equal(second.losses.rejected, 2);
  assert.equal(spool.status().pending, 0);
  assert.match(readFileSync(pagePath, "utf8"), /Sample 7 passed/);
});
