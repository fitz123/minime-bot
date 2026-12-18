import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { stringify } from "yaml";
import fs, { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { test, type TestContext } from "node:test";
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
import { extractDocumentFacts, readDocumentText, resolveDocumentPoppler, type DocumentExtractor, type DocumentPair } from "../quiet-document-extraction.js";
import { matchQuietDocumentRequest, QuietDocumentIntake } from "../quiet-document-intake.js";
import { createTelegramBot } from "../telegram-bot.js";
import { log } from "../logger.js";
import { itineraryPdf } from "./fixtures/itinerary-pdf.js";
import type { SessionManager } from "../session-manager.js";
import type { BotConfig, StreamLine } from "../types.js";

const group = -7;
const projectPage = "wiki/pages/project/fixture.md";
const botUser = { id: 90, is_bot: true, first_name: "Fixture", username: "fixture_bot" } as const;

function createQuietIntakeFixtureBot(t: TestContext, root: string, ...args: Parameters<typeof createTelegramBot>) {
  if (!fs.realpathSync(root).startsWith(`${fs.realpathSync(process.cwd())}${sep}`)) return createTelegramBot(...args);
  // Focused runs keep synthetic spool fixtures inside the checkout. Suppress
  // repository-marker probes during startup while exercising capture on disk.
  const existsSync = fs.existsSync;
  const probe = t.mock.method(fs, "existsSync", (path: fs.PathLike) =>
    !(typeof path === "string" && basename(path) === ".git") && existsSync(path));
  syncBuiltinESMExports();
  try { return createTelegramBot(...args); }
  finally {
    probe.mock.restore();
    syncBuiltinESMExports();
  }
}

function createQuietIntakeRoutingHarness(t: TestContext, root: string, options?: {
  extractor: DocumentExtractor;
  onAgentMessage?: (text: string) => Promise<void>;
}) {
  const workspace = join(root, "agent");
  const now = Math.floor(Date.now() / 1000);
  const config: BotConfig = {
    telegramToken: "test:fixture", whisperModelPath: "/tmp/fixture-model",
    agents: { main: { id: "main", workspaceCwd: workspace, model: "openai-codex/fixture" } },
    bindings: [{ chatId: group, kind: "group", agentId: "main" }, { chatId: -8, kind: "group", agentId: "main" }],
    sessionDefaults: { idleTimeoutMs: 60000, maxConcurrentSessions: 2, maxMessageAgeMs: 600000, maxMediaBytes: options ? 4096 : 1024, requireMention: true },
    quietIntake: { chatId: group, agentId: "main", projectPage, stateDir: join(root, "spool"), activationSecond: now - 30 },
  };
  const settings = config.quietIntake!;
  const spool = new QuietIntakeSpool(settings, config.agents.main, () => now);
  const calls: string[] = [];
  const agentMessages: { key: string; agent: string; text: string; imagePaths?: string[] }[] = [];
  const manager = {
    holdHumanInput() { calls.push("hold"); return () => {}; },
    isWorkerLane: () => false,
    getActive: () => undefined,
    touchActivity() { calls.push("touch"); },
    steerSessionMessage: async () => { calls.push("steer"); return false; },
    getOrCreateSession: async () => { calls.push("open"); return {}; },
    deliverPendingRecoveryNotice: async () => false,
    async *sendSessionMessage(key: string, agent: string, text: string, sendOptions?: Parameters<SessionManager["sendSessionMessage"]>[3]): AsyncGenerator<StreamLine> {
      sendOptions?.beforeDispatch?.(fs.realpathSync(workspace));
      agentMessages.push({ key, agent, text, imagePaths: sendOptions?.imagePaths });
      await options?.onAgentMessage?.(text);
      yield { type: "result", result: "NO_REPLY" } as StreamLine;
    },
  } as unknown as SessionManager;
  const drafts = new ActiveDraftCoordinator();
  t.mock.method(drafts, "suspend", () => calls.push("draft"));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { bot, messageQueue } = createQuietIntakeFixtureBot(t, root, config, manager, {
    draftCoordinator: drafts, loadConfig: () => config, quietDocumentExtractor: options?.extractor,
  });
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
  return { agentMessages, bot, calls, config, deliver, message, messageQueue, now, settings, spool };
}

const ALPHA = ["Itinerary", "Booking reference: FIXTUREALPHA", "Departure: JFK 2026-12-10 09:00 -05:00", "Arrival: LAX 2026-12-10 12:00 -08:00"];
const BETA = ["Itinerary", "Booking reference: FIXTUREBETA", "Passenger: Ada Fixture", "Departure: LAX 15 Dec 2026 17:00 -08:00", "Arrival: JFK 16 Dec 2026 01:30 -05:00"];
const PDF_RECEIPT = [
  "North Coast Travel", "E-ticket receipt", "Thank you for booking with North Coast Travel.",
  "Booking reference: K4H2VJ", "Passenger: Rowan Practice", "Ticket number: 000-2468101357", "Booking status: Confirmed", "",
  "Flight itinerary", "All times are local to the respective airports.",
  "Flight NX 413", "Departs: New York (JFK), Thu, Dec 10, 2026 at 9:00 AM", "Arrives: Los Angeles (LAX), 10 December 2026 at 12:00 PM",
  "Flight NX 482", "Departure: Los Angeles (LAX), 10 December 2026 at 3:15 PM", "Arrival: Seattle (SEA), 10 December 2026 at 6:00 PM", "",
  "Fare and payment", "Total paid: USD 418.20", "Paid using card ending in 6074.", "Check in online before you arrive at the airport.",
];
const MAIL_RECEIPT = [
  "Подтверждение бронирования", "Маршрут-квитанция отправлена на receipt-fixture@example.invalid",
  "Код бронирования: W7M3TP", "Пассажир: Проверка Перелёта", "Статус бронирования: Подтверждено", "",
  "Ваши рейсы", "Рейс NX 672", "Вылет: Сиэтл (SEA), 15 декабря 2026 в 17:00", "Прилёт: Нью-Йорк (JFK), 16 декабря 2026 в 01:30",
  "Время указано местное для каждого аэропорта.", "", "Данные об оплате", "Билет оплачен. Возьмите документ для регистрации.",
];
const RECEIPT_PRIVATE = /North Coast Travel|K4H2VJ|Rowan Practice|2468101357|418\.20|6074|receipt-fixture|W7M3TP|Проверка Перелёта/u;
const EN_REQUEST = "@fixture_bot add both documents to the trip calendar";
const RU_REQUEST = "@fixture_bot внеси оба в календарь поездки";

function fixtureSubscription(root: string) {
  const profile = join(root, "profile");
  mkdirSync(profile, { mode: 0o700 });
  const authFile = join(profile, "auth.json");
  const payload = Buffer.from(JSON.stringify({
    "https://api.openai.com/auth": { chatgpt_account_id: "fixture-account" },
  })).toString("base64url");
  writeFileSync(authFile, JSON.stringify({
    "openai-codex": { type: "oauth", access: `fixture.${payload}.fixture`, refresh: "fixture", expires: Date.now() + 3600_000 },
  }), { mode: 0o600 });
  return { profile, authFile };
}

function pipeDocumentFixturePi(root: string): DocumentExtractor {
  const { profile } = fixtureSubscription(root);
  return (_agent, cwd, documents, signal) => new Promise((resolve, reject) => {
    const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
    const child = spawn(process.execPath, ["--import", here("./fixtures/quiet-intake-pi-transport.mjs"), "--import",
      import.meta.resolve("tsx"), here("../quiet-intake-pi.ts")], {
      cwd, env: { HOME: root, PATH: process.env.PATH, PI_CODING_AGENT_DIR: profile, TMPDIR: root, TSX_DISABLE_CACHE: "1" },
      signal, stdio: ["pipe", "pipe", "ignore"],
    });
    let output = "";
    child.stdout.setEncoding("utf8").on("data", chunk => { output += chunk; });
    child.on("error", reject);
    child.on("close", code => code === 0 ? resolve(output) : reject(new Error("Fixture Pi failed")));
    child.stdin.end(JSON.stringify({ mode: "documents", model: "openai-codex/gpt-5.5", thinking: "off", input: { documents } }));
  });
}

function documentFixture(t: TestContext, root: string, extractor: DocumentExtractor, usePdf = false,
  onAgentMessage?: (text: string) => Promise<void>, sources = [ALPHA, BETA]) {
  mkdirSync(join(root, "agent"));
  const fixture = createQuietIntakeRoutingHarness(t, root, { extractor, onAgentMessage });
  const bodies = new Map([
    ["fixture-alpha", usePdf ? itineraryPdf([sources[0]]) : Buffer.from(sources[0].join("\n"))],
    ["fixture-beta", Buffer.from(sources[1].join("\n"))],
  ]);
  const metadata: string[] = [];
  const downloads: string[] = [];
  const notices: string[] = [];
  const noticeTopics: unknown[] = [];
  const truncated = new Set<string>();
  fixture.bot.api.config.use(async (prev, method, payload, signal) => {
    if (method === "sendMessage" && "text" in payload) {
      notices.push(String(payload.text));
      noticeTopics.push("message_thread_id" in payload ? payload.message_thread_id : undefined);
    }
    if (method !== "getFile" || !("file_id" in payload)) return prev(method, payload, signal);
    const id = String(payload.file_id);
    metadata.push(id);
    assert.ok(signal && !signal.aborted);
    return { ok: true, result: { file_path: `documents/${id}`, file_size: bodies.get(id)?.length } } as never;
  });
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    const id = url.split("/").at(-1)!;
    assert.equal(url, `https://api.telegram.org/file/bottest:fixture/documents/${id}`);
    assert.ok(init?.signal && !init.signal.aborted);
    downloads.push(id);
    const bytes = bodies.get(id)!;
    return new Response(new ReadableStream({ start(controller) {
      controller.enqueue(bytes.subarray(0, 7));
      controller.enqueue(bytes.subarray(7, truncated.has(id) ? bytes.length - 1 : bytes.length));
      controller.close();
    } }));
  });
  const upload = (id: number, name: string, extra?: Record<string, unknown>, file?: Record<string, unknown>) =>
    fixture.deliver(id, { date: fixture.now + 1, ...extra, document: {
      file_id: `fixture-${name}`, file_unique_id: `unique-${name}`, file_name: `marker-${name}.${usePdf && name === "alpha" ? "pdf" : "txt"}`,
      mime_type: usePdf && name === "alpha" ? "application/pdf" : "text/plain",
      file_size: bodies.get(`fixture-${name}`)?.length, ...file,
    } });
  const request = (id: number, text = EN_REQUEST, extra?: Record<string, unknown>) =>
    fixture.deliver(id, { date: fixture.now + 2, text, entities: [{ type: "mention", offset: 0, length: "@fixture_bot".length }], ...extra });
  return { ...fixture, bodies, metadata, downloads, notices, noticeTopics, truncated, upload, request };
}

test("#295 real grammY and pinned Pi hand off complete receipt itineraries with airport-local times", async t => {
  const root = mkdtempSync(join(tmpdir(), "quiet-intake-documents-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const transcript = join(root, "main-transcript.jsonl");
  const logs: unknown[] = [];
  for (const level of ["debug", "info", "warn", "error"] as const) t.mock.method(log, level, (...args: unknown[]) => logs.push(args));
  const usePdf = !!resolveDocumentPoppler();
  const extract = pipeDocumentFixturePi(root);
  let extractions = 0;
  const f = documentFixture(t, root, (...args) => { extractions++; return extract(...args); }, usePdf, async text => {
    writeFileSync(transcript, JSON.stringify({ prompt: text, output: "NO_REPLY" }) + "\n");
  }, [PDF_RECEIPT, MAIL_RECEIPT]);
  const service = f.message(40, { forum_topic_created: { name: "Fixture" }, message_thread_id: 40 });
  const topic = { message_thread_id: 40, reply_to_message: service };
  await f.upload(101, "alpha", topic);
  await f.upload(102, "beta", topic);
  await f.upload(101, "alpha", topic);
  assert.deepEqual([f.calls, f.metadata, f.downloads, f.agentMessages, f.notices], [[], [], [], [], []]);
  assert.equal(f.spool.status().pending, 0);
  assert.equal(lookupMessage(group, 101), undefined);
  assert.equal(lookupMessage(group, 102), undefined);

  await f.request(103, EN_REQUEST, { ...topic, entities: [
    { type: "mention", offset: 0, length: "@fixture_bot".length },
    { type: "bold", offset: 13, length: 8 },
    { type: "italic", offset: 22, length: 9 },
  ] });
  await f.messageQueue.waitForIdle();
  assert.deepEqual(f.metadata, ["fixture-alpha", "fixture-beta"]);
  assert.deepEqual(f.downloads, f.metadata);
  assert.deepEqual(f.notices, []);
  assert.equal(f.agentMessages.length, 1);
  const [delivered] = f.agentMessages;
  assert.equal(delivered.key, `${group}:40`);
  assert.equal(delivered.agent, "main");
  assert.equal(delivered.imagePaths, undefined);
  assert.match(delivered.text, /Add both documents to the trip calendar\./);
  assert.match(delivered.text, /Verify that each printed place and airport code agree/);
  assert.match(delivered.text, /Resolve airport-local times for each endpoint airport and date/);
  assert.deepEqual(JSON.parse(delivered.text.split("\n").at(-1)!), [
    { status: "confirmed", segments: [
      { departure: { airport: "JFK", place: "New York", date: "2026-12-10", time: "09:00", timeBasis: "airport-local" },
        arrival: { airport: "LAX", place: "Los Angeles", date: "2026-12-10", time: "12:00", timeBasis: "airport-local" } },
      { departure: { airport: "LAX", place: "Los Angeles", date: "2026-12-10", time: "15:15", timeBasis: "airport-local" },
        arrival: { airport: "SEA", place: "Seattle", date: "2026-12-10", time: "18:00", timeBasis: "airport-local" } },
    ] },
    { status: "confirmed", segments: [
      { departure: { airport: "SEA", place: "Сиэтл", date: "2026-12-15", time: "17:00", timeBasis: "airport-local" },
        arrival: { airport: "JFK", place: "Нью-Йорк", date: "2026-12-16", time: "01:30", timeBasis: "airport-local" } },
    ] },
  ]);
  assert.deepEqual(f.spool.snapshot().map(record => record.text.trim()), ["add both documents to the trip calendar"]);
  const incompleteReceipt = PDF_RECEIPT.filter(line => !line.startsWith("Arrival: Seattle"));
  f.bodies.set("fixture-alpha", usePdf ? itineraryPdf([incompleteReceipt]) : Buffer.from(incompleteReceipt.join("\n")));
  await f.upload(104, "alpha", topic);
  await f.upload(105, "beta", topic);
  await f.request(106, "@fixture_bot add both to the trip calendar", topic);
  await f.messageQueue.waitForIdle();
  assert.equal(extractions, 1, "an incomplete receipt is rejected before Pi");
  assert.equal(f.agentMessages.length, 1, "an incomplete receipt dispatches no second turn");
  assert.match(f.notices.at(-1)!, /Could not prepare both documents/);
  assert.deepEqual(f.noticeTopics, [40]);
  if (usePdf) {
    await f.upload(107, "alpha", topic);
    await f.upload(108, "beta", topic);
    const path = process.env.PATH;
    try {
      process.env.PATH = root;
      await f.request(109, EN_REQUEST, topic);
      await f.request(110, EN_REQUEST, topic);
    } finally {
      if (path === undefined) delete process.env.PATH;
      else process.env.PATH = path;
    }
    assert.equal(f.metadata.length, 4);
    assert.deepEqual(f.noticeTopics, [40, 40, 40]);
    for (const notice of f.notices.slice(-2)) assert.match(notice, /Wait for both to expire before uploading a new pair/);
  }
  assert.deepEqual(readdirSync(join(root, "profile")), ["auth.json"]);
  assert.deepEqual(readdirSync(join(root, "agent")), []);
  const durable = [readFileSync(transcript, "utf8"), JSON.stringify(logs), ...readdirSync(f.settings.stateDir)
    .map(name => readFileSync(join(f.settings.stateDir, name), "utf8"))];
  for (const value of durable) {
    assert.doesNotMatch(value, RECEIPT_PRIVATE);
    assert.doesNotMatch(value, /fixture-alpha|fixture-beta|marker-(alpha|beta)|(?:Departure|Arrival|Departs|Arrives|Вылет|Прилёт):|All times are local|Время указано местное/u);
  }
});

function fixtureEvidence(documents: DocumentPair) {
  return { sources: documents.map((document, index) => {
    const lines = document.split("\n");
    const departures = lines.filter(line => /^(?:Departure|Departs|Вылет): /u.test(line));
    const arrivals = lines.filter(line => /^(?:Arrival|Arrives|Прилёт): /u.test(line));
    return { source: index + 1, state: "resolved", passenger: lines.find(line => line.startsWith("Passenger: ")) ?? null,
      segments: departures.map((departure, leg) => ({ departure, arrival: arrivals[leg] })) };
  }) };
}

test("#295 receipt evidence rejects missing, ambiguous, or out-of-section legs", async () => {
  const first = PDF_RECEIPT.join("\n");
  const second = MAIL_RECEIPT.join("\n");
  const documents: DocumentPair = [first, second];
  const result = await extractDocumentFacts(documents, async selected => {
    assert.doesNotMatch(selected.join("\n"), RECEIPT_PRIVATE);
    return JSON.stringify(fixtureEvidence(selected));
  });
  assert.equal(result?.[0].segments.length, 2);
  assert.equal(result?.[1].segments.length, 1);
  for (const invalid of [
    first.replace(/\nArrival: Seattle[^\n]+/, ""),
    first.replace("Thu, Dec 10, 2026", "10/12/2026"),
    first.replace("Thu, Dec 10, 2026", "Tue, Dec 10, 2026"),
    first.replace("All times are local to the respective airports.\n", ""),
    first.replace("New York (JFK)", "New York (JFK or EWR)"),
    first.replace("Booking status: Confirmed", "Booking status: Cancelled"),
    first.replace("10 December 2026 at 3:15 PM", "10 December 2026 at 11:15 AM"),
    first.replace("10 December 2026 at 3:15 PM", "10 December 2026 at 12:00 PM"),
    first.replace("Flight NX 482", "Flight nx0413")
      .replace("Los Angeles (LAX), 10 December 2026 at 3:15 PM", "New York (JFK), 10 December 2026 at 3:15 PM"),
    first.replace("Fare and payment", "Total due"),
    first.replace("Fare and payment", "Your flights"),
    `${first}\nFlight NX 613 - onward travel`,
    `${first}\nArrival: Portland (PDX), 10 December 2026 at 7:00 PM`,
  ]) {
    assert.equal(await extractDocumentFacts([invalid, second], async () => assert.fail("Unsupported receipt reached Pi")), undefined);
  }
  const conflictingReturn = second.replace("Рейс NX 672", "Рейс nx0413")
    .replace("Сиэтл (SEA)", "Нью-Йорк (JFK)")
    .replace("Нью-Йорк (JFK), 16 декабря", "Лос-Анджелес (LAX), 11 декабря")
    .replace("15 декабря", "10 декабря").replace("16 декабря", "11 декабря");
  assert.equal(await extractDocumentFacts([first, conflictingReturn], async () => assert.fail("Conflicting flight reached Pi")), undefined);
  const multiStop = first.replace("Flight NX 482", "Flight NX 413");
  assert.ok(await extractDocumentFacts([multiStop, second], async input => JSON.stringify(fixtureEvidence(input))));
  for (const incomparable of [
    first.replace("Los Angeles (LAX), 10 December 2026 at 3:15 PM", "Portland (PDX), 10 December 2026 at 11:15 AM"),
    first.replace("Los Angeles (LAX), 10 December 2026 at 3:15 PM", "Los Angeles (LAX), 10 December 2026 at 11:15 AM -08:00"),
  ]) {
    const facts = await extractDocumentFacts([incomparable, second], async input => JSON.stringify(fixtureEvidence(input)));
    assert.ok(facts, "Main verifies connections with incomparable clocks");
  }
  const wrongLeg = fixtureEvidence(documents);
  wrongLeg.sources[0].segments[0].arrival = wrongLeg.sources[0].segments[1].arrival;
  assert.equal(await extractDocumentFacts(documents, async () => JSON.stringify(wrongLeg)), undefined);
});

test("#295 requires complete source-native evidence and supported page and text formats", async t => {
  const first = [...ALPHA, "Departure: LAX 2026-12-10 15:00 -08:00", "Arrival: SFO 2026-12-10 16:00 -08:00"].join("\n");
  const second = BETA.join("\n");
  const documents: DocumentPair = [first, second];
  const extract = (value: DocumentPair) => Promise.resolve(JSON.stringify(fixtureEvidence(value)));
  assert.equal((await extractDocumentFacts(documents, extract))?.[0].segments.length, 2);
  for (const change of [
    (result: ReturnType<typeof fixtureEvidence>) => { result.sources.reverse(); },
    (result: ReturnType<typeof fixtureEvidence>) => { result.sources[0].segments[0].arrival = result.sources[1].segments[0].arrival; },
    (result: ReturnType<typeof fixtureEvidence>) => { result.sources[0].segments[0].departure = ALPHA[2].replace("12-10", "12-11"); },
    (result: ReturnType<typeof fixtureEvidence>) => { result.sources[0].segments.pop(); },
    (result: ReturnType<typeof fixtureEvidence>) => { result.sources[0].segments[1] = result.sources[0].segments[0]; },
    (result: ReturnType<typeof fixtureEvidence>) => { result.sources[1].state = "uncertain"; },
  ]) {
    const response = fixtureEvidence(documents);
    change(response);
    assert.equal(await extractDocumentFacts(documents, async () => JSON.stringify(response)), undefined);
  }
  const noModel = async () => assert.fail("Unsupported source cannot reach Pi");
  for (const invalid of [first.replace("2026-12-10", "12/10/2026"), first.replace("2026-12-10", "2026-11-31"),
    `${first}\nDeparture: SFO 2026-12-18 17:00 -08:00`, `${first}\nOther itinerary: unknown`, first.replace(" -05:00", "")]) {
    assert.equal(await extractDocumentFacts([invalid, second], noModel), undefined);
  }
  const signal = AbortSignal.timeout(5000);
  await assert.rejects(readDocumentText(Buffer.from([0xff, 0x80]), "text", undefined, signal));
  await assert.rejects(readDocumentText(Buffer.alloc(16 * 1024 + 1, 65), "text", undefined, signal));
  await assert.rejects(readDocumentText(Buffer.from("invalid PDF"), "pdf", undefined, signal));
  const poppler = resolveDocumentPoppler();
  await t.test("installed Poppler rejects blank and mixed-text pages and page overflow", { skip: !poppler }, async () => {
    assert.match(await readDocumentText(itineraryPdf([ALPHA]), "pdf", poppler, signal), /Departure: JFK/);
    await assert.rejects(readDocumentText(itineraryPdf([[]]), "pdf", poppler, signal));
    await assert.rejects(readDocumentText(itineraryPdf([ALPHA, []]), "pdf", poppler, signal));
    await assert.rejects(readDocumentText(itineraryPdf(Array.from({ length: 5 }, () => ALPHA)), "pdf", poppler, signal));
  });
});

test("#295 lane and sender isolation, exact grammar, ambiguity, and failed-pair settlement", async t => {
  const root = mkdtempSync(join(tmpdir(), "quiet-intake-failures-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let extractionCount = 0;
  const f = documentFixture(t, root, async (_agent, _cwd, documents) => {
    extractionCount++;
    const result = fixtureEvidence(documents);
    result.sources[0].segments[0].departure = ALPHA[2].replace("12-10", "12-11");
    return JSON.stringify(result);
  });
  for (const invalid of [`${EN_REQUEST}\nnow`, "@fixture_bot don't add both to the trip calendar",
    "@different_bot add both to the trip calendar", "@fixture_bot предложи внести оба в календарь поездки"]) {
    assert.equal(matchQuietDocumentRequest(invalid, "fixture_bot"), undefined);
  }
  for (const text of [EN_REQUEST, "@fixture_bot add both to the trip calendar!"]) {
    assert.equal(matchQuietDocumentRequest(text, "fixture_bot"), "en");
  }
  for (const text of [RU_REQUEST, "@fixture_bot внеси оба документа в календарь поездки", "@fixture_bot добавь оба в календарь поездки",
    "@FIXTURE_BOT добавь оба документа в календарь поездки."]) {
    assert.equal(matchQuietDocumentRequest(text, "fixture_bot"), "ru");
  }

  await f.upload(201, "alpha");
  await f.upload(202, "beta", { caption: "Text remains eligible." });
  await f.upload(203, "beta", { forward_origin: { type: "hidden_user", sender_user_name: "Fixture", date: f.now } });
  await f.request(204);
  await f.upload(205, "beta");
  await f.request(206, RU_REQUEST, { from: { id: 2, is_bot: false, first_name: "Other fixture" } });
  await f.request(207, EN_REQUEST, { message_thread_id: 50 });
  for (const [index, type] of ["spoiler", "code", "blockquote"].entries()) {
    await f.request(231 + index, EN_REQUEST, { entities: [{ type, offset: 0, length: EN_REQUEST.length }] });
  }
  await f.request(234, EN_REQUEST, { forward_origin: { type: "hidden_user", sender_user_name: "Fixture", date: f.now } });
  await f.request(235, EN_REQUEST, { external_reply: { origin: { type: "hidden_user", sender_user_name: "Fixture", date: f.now } } });
  await f.request(208, EN_REQUEST, { reply_to_message: f.message(9, { text: "Quoted parent" }), quote: { text: "Quoted", position: 0 } });
  await f.request(209, "@fixture_bot Don't add both to the trip calendar");
  t.mock.timers.tick(5000);
  await f.messageQueue.waitForIdle();
  assert.equal(f.notices.length, 3);
  assert.match(f.notices[1], /Не удалось/);
  assert.deepEqual(f.noticeTopics, [undefined, undefined, 50]);
  assert.deepEqual(f.metadata, []);
  assert.ok(f.spool.snapshot().some(record => record.text === "Text remains eligible."));
  assert.equal(f.agentMessages.length, 1);
  assert.match(f.agentMessages[0].text, /Don't add both/);

  await f.request(210);
  await f.messageQueue.waitForIdle();
  assert.equal(extractionCount, 1);
  assert.deepEqual(f.metadata, ["fixture-alpha", "fixture-beta"]);
  assert.equal(f.agentMessages.length, 1);
  assert.match(f.notices.at(-1)!, /Could not prepare both/);
  await f.request(211);
  assert.equal(f.metadata.length, 2, "failed claim cannot be retried implicitly");

  await f.upload(212, "alpha");
  await f.upload(213, "beta");
  await f.upload(214, "unknown", undefined, { mime_type: "application/octet-stream" });
  await f.request(215);
  assert.equal(f.metadata.length, 2, "an unsupported third candidate still makes the pair ambiguous");
  assert.equal(f.agentMessages.length, 1);

  const otherTopic = { message_thread_id: 50 };
  f.truncated.add("fixture-beta");
  await f.upload(216, "alpha", otherTopic);
  await f.upload(217, "beta", otherTopic);
  await f.request(218, EN_REQUEST, otherTopic);
  await f.messageQueue.waitForIdle();
  assert.deepEqual(f.downloads, ["fixture-alpha", "fixture-beta", "fixture-alpha", "fixture-beta"]);
  assert.equal(extractionCount, 1, "neither source is sent to Pi after an incomplete download");
  assert.equal(f.agentMessages.length, 1);
  assert.match(f.notices.at(-1)!, /Could not prepare both/);
  await f.upload(219, "alpha", otherTopic, { file_size: 3_900 });
  await f.upload(220, "beta", otherTopic, { file_size: 300 });
  await f.request(221, EN_REQUEST, otherTopic);
  await f.messageQueue.waitForIdle();
  assert.equal(f.metadata.length, 4, "aggregate size is checked before getFile");
});

test("#295 keeps an ordered fence before, during and after preparation and honors /stop", async t => {
  const root = mkdtempSync(join(tmpdir(), "quiet-intake-fence-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let releaseFirst!: () => void;
  let firstEntered!: () => void;
  const first = new Promise<void>(resolve => { firstEntered = resolve; });
  let releaseExtraction!: () => void;
  let startedExtraction!: () => void;
  const extracting = new Promise<void>(resolve => { startedExtraction = resolve; });
  let startedSecond!: () => void;
  const secondExtraction = new Promise<void>(resolve => { startedSecond = resolve; });
  let extractionCount = 0;
  const f = documentFixture(t, root, async (_agent, _cwd, documents, signal) => {
    if (++extractionCount === 1) {
      await new Promise<void>(resolve => { releaseExtraction = resolve; startedExtraction(); });
      return JSON.stringify(fixtureEvidence(documents));
    }
    return new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      startedSecond();
    });
  }, false, async text => {
    if (text.includes("first ordinary")) await new Promise<void>(resolve => { releaseFirst = resolve; firstEntered(); });
  });

  await f.request(301, "@fixture_bot first ordinary");
  t.mock.timers.tick(5000);
  await first;
  await f.upload(302, "alpha");
  await f.upload(303, "beta");
  await f.request(304, RU_REQUEST.replace("@fixture_bot", "@FIXTURE_BOT"));
  await f.request(305, "@fixture_bot while waiting");
  assert.deepEqual(f.downloads, []);
  assert.ok(!f.calls.includes("steer"));
  releaseFirst();
  await extracting;
  await f.request(306, "@fixture_bot during extraction");
  releaseExtraction();
  await f.messageQueue.waitForIdle();
  assert.equal(f.agentMessages.length, 3);
  assert.match(f.agentMessages[0].text, /first ordinary/);
  assert.match(f.agentMessages[1].text, /Внеси оба документа в календарь поездки/);
  assert.doesNotMatch(f.agentMessages[1].text, /while waiting|during extraction/);
  assert.match(f.agentMessages[2].text, /while waiting[\s\S]*during extraction/);
  assert.ok(!f.calls.includes("steer"));

  const topic = { message_thread_id: 40 };
  await f.upload(307, "alpha", topic);
  await f.upload(308, "beta", topic);
  await f.request(309, EN_REQUEST, topic);
  await secondExtraction;
  const stop = { ...topic, text: "/stop", entities: [{ type: "bot_command", offset: 0, length: 5 }],
    reply_to_message: f.message(309, { ...topic, text: EN_REQUEST }) };
  await f.deliver(310, { ...stop, from: { id: 2, is_bot: false, first_name: "Another fixture" } });
  await f.deliver(311, { ...stop, reply_to_message: f.message(302, { ...topic, text: "An unrelated message" }) });
  assert.equal(f.messageQueue.hasStandalone(`${group}:40`), true);
  assert.deepEqual(f.notices, []);
  await f.deliver(312, { ...stop, text: "/stop Fixture changed the connection." });
  await f.messageQueue.waitForIdle();
  assert.equal(f.agentMessages.length, 3);
  assert.match(f.notices.at(-1)!, /Document request stopped/);
  assert.deepEqual(f.noticeTopics, [40]);
  assert.ok(f.spool.snapshot().some(record => record.text === "Fixture changed the connection."));
  assert.equal(f.messageQueue.hasStandalone(`${group}:40`), false);
});

test("#295 rejects late and expired updates and holds ambiguity after a live eviction", () => {
  let now = Date.now();
  const second = () => Math.floor(now / 1000);
  const refs = new QuietDocumentIntake(second() - 3_600, () => now);
  const put = (id: number, lane: string, date = second() + 1) => refs.record({ id, date, lane, uploader: 1,
    document: { file_id: `file-${id}`, mime_type: "text/plain" } });
  put(1, "target", second() - 3600);
  put(2, "target");
  assert.equal(refs.priorPair("target", 1, 3, second() + 2), undefined);
  put(3, "target");
  put(4, "target");
  for (let id = 5; id <= 66; id++) put(id, "another");
  assert.equal(refs.priorPair("target", 1, 67, second() + 2), undefined);
  now += 1_000_000;
  assert.equal(refs.priorPair("target", 1, 67, second() + 2), undefined);
  put(68, "target");
  put(69, "target");
  assert.deepEqual(refs.priorPair("target", 1, 70, second() + 2)?.claim()?.map(ref => ref.fileId), ["file-68", "file-69"]);
  put(68, "target");
  put(69, "target");
  assert.equal(refs.priorPair("target", 1, 71, second() + 2), undefined);
});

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

  const { agentMessages, bot, calls, config, deliver, message, now, settings, spool } = createQuietIntakeRoutingHarness(t, root);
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
  assert.ok(agentMessages.some(message => message.text.includes("addressed")));
  assert.ok(agentMessages.some(message => message.text.includes("A direct rich reply.")));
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
  const { profile, authFile } = fixtureSubscription(root);
  const workspace = join(root, "workspace");
  mkdirSync(workspace);
  writeFileSync(join(workspace, "AGENTS.md"), "ISOLATION_MARKER_CONTEXT");
  writeFileSync(join(profile, "APPEND_SYSTEM.md"), "ISOLATION_MARKER_APPEND_SYSTEM");
  const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
  const request = JSON.stringify({ model: "openai-codex/gpt-5.5", thinking: "off",
    input: { projectContext: "Synthetic instrument.", messages: [{ id: "fixture", date: 1, text: "Calibration succeeded." }] } });
  const run = () => spawnSync(process.execPath, [
    "--import", here("./fixtures/quiet-intake-pi-transport.mjs"),
    "--import", import.meta.resolve("tsx"), here("../quiet-intake-pi.ts"),
  ], {
    cwd: workspace, env: { HOME: root, PI_CODING_AGENT_DIR: profile, PI_OFFLINE: "1", TMPDIR: root, TSX_DISABLE_CACHE: "1" },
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

test("Anthropic digest sends one request with message threads disabled", t => {
  const root = mkdtempSync(join(tmpdir(), "quiet-intake-anthropic-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { profile, authFile } = fixtureSubscription(root);
  writeFileSync(authFile, JSON.stringify({
    anthropic: { type: "oauth", access: "sk-ant-oat-fixture", refresh: "fixture", expires: Date.now() + 3600_000 },
  }));
  const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
  const completed = spawnSync(process.execPath, [
    "--import", here("./fixtures/quiet-intake-pi-transport.mjs"),
    "--import", import.meta.resolve("tsx"), here("../quiet-intake-pi.ts"),
  ], {
    cwd: root, env: { HOME: root, PI_CODING_AGENT_DIR: profile, PI_OFFLINE: "1", TMPDIR: root, TSX_DISABLE_CACHE: "1" },
    encoding: "utf8", timeout: 15_000,
    input: JSON.stringify({ model: "anthropic/claude-opus-4-6", thinking: "off",
      input: { projectContext: "Synthetic instrument.", messages: [{ id: "fixture", date: 1, text: "Calibration succeeded." }] } }),
  });
  assert.equal(completed.status, 1, completed.stderr);
  assert.equal(completed.stdout, "");
  const requests = readFileSync(join(root, "anthropic-digest-requests.jsonl"), "utf8")
    .trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(requests, [{ model: "claude-opus-4-6", thread: null, threadsBeta: false }]);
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
  const { bot, pollProgress } = createQuietIntakeFixtureBot(t, root, config, {} as SessionManager);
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
