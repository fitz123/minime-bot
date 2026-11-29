import { createHash } from "node:crypto";
import {
  lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { quietIntakeScope, type QuietIntakeConfig } from "./quiet-intake-config.js";
import { acquireRuntimeGuard, inspectProcessStartToken, StartupConflictError } from "./runtime-guard.js";
import type { AgentConfig } from "./types.js";

export const QUIET_INTAKE_TTL_SECONDS = 72 * 60 * 60;
export const QUIET_INTAKE_MAX_TEXT_BYTES = 2400;
const MAX_PENDING = 48;
const MAX_RECORDS = 192;
const MAX_COUNT = 9999;
const RECORD_NAME = /^[a-f0-9]{64}\.json$/;

export interface QuietIntakeRecord {
  id: string;
  date: number;
  text: string;
}

export interface QuietIntakeLosses {
  expired: number;
  rejected: number;
  error: number;
}

type Entry = { scope: string; date: number; order?: number; text?: string };

const noLosses = (): QuietIntakeLosses => ({ expired: 0, rejected: 0, error: 0 });
const LOSS_KEYS = ["expired", "rejected", "error"] as const;
const digest = (text: string): string => createHash("sha256").update(text).digest("hex");

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

export async function retryQuietIntakeLock<T>(action: () => T): Promise<T> {
  for (const wait of [15, 30, 60, 120]) {
    try { return action(); }
    catch (error) {
      if (!(error instanceof StartupConflictError)) throw error;
      await delay(wait);
    }
  }
  return action();
}

export class QuietIntakeSpool {
  private readonly scope: string;
  private readonly root: string;
  private readonly startToken = inspectProcessStartToken(process.pid);

  constructor(
    readonly settings: QuietIntakeConfig,
    agent: AgentConfig,
    private readonly now = () => Math.floor(Date.now() / 1000),
  ) {
    this.root = settings.stateDir;
    this.scope = digest(quietIntakeScope(settings, { ...agent, workspaceCwd: realpathSync(agent.workspaceCwd) }));
  }

  private lock(kind: "quiet-intake-digest" | "quiet-intake-state") {
    try { mkdirSync(this.root, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    const stat = lstatSync(this.root);
    if (!stat.isDirectory() || (stat.mode & 0o777) !== 0o700 || stat.uid !== process.getuid?.()) {
      throw new Error("Unsafe quiet intake runtime directory");
    }
    return acquireRuntimeGuard({
      lockRoot: this.root, resources: [{ kind, value: this.root }],
      recordMetric: () => {}, writeLog: () => {},
      processStartToken: pid => pid === process.pid ? this.startToken : inspectProcessStartToken(pid),
    });
  }

  private read(name: string, maxBytes: number): string | undefined {
    const path = join(this.root, name);
    try {
      const stat = lstatSync(path);
      if (!stat.isFile() || (stat.mode & 0o777) !== 0o600 || stat.uid !== process.getuid?.() || stat.size > maxBytes) {
        throw new Error("Invalid quiet intake state");
      }
      return readFileSync(path, "utf8");
    } catch (error) {
      if (missing(error)) return undefined;
      throw error;
    }
  }

  private remove(name: string): void {
    try { unlinkSync(join(this.root, name)); }
    catch (error) { if (!missing(error)) throw error; }
  }

  // All spool mutations hold the short state lock. A process killed before
  // rename leaves at most this one incomplete file for the next holder.
  private put(name: string, value: object): void {
    const temporary = "pending.tmp";
    try {
      writeFileSync(join(this.root, temporary), JSON.stringify(value), { mode: 0o600, flag: "wx" });
      renameSync(join(this.root, temporary), join(this.root, name));
    } finally {
      this.remove(temporary);
    }
  }

  private withState<T>(action: () => T): T {
    const lock = this.lock("quiet-intake-state");
    try {
      this.remove("pending.tmp");
      return action();
    } finally {
      lock.release();
    }
  }

  private losses(name = "losses.json"): QuietIntakeLosses {
    const value = JSON.parse(this.read(name, 256) ?? "{}") as Partial<QuietIntakeLosses> | null;
    const counters = noLosses();
    for (const key of LOSS_KEYS) {
      const count = value?.[key];
      if (typeof count === "number" && Number.isSafeInteger(count) && count >= 0) counters[key] = Math.min(MAX_COUNT, count);
    }
    return counters;
  }

  private addLosses(delta: Partial<QuietIntakeLosses>): void {
    const counters = this.losses();
    for (const key of LOSS_KEYS) {
      counters[key] = Math.min(MAX_COUNT, counters[key] + (delta[key] ?? 0));
    }
    this.put("losses.json", counters);
  }

  private inspect(): Map<string, Entry> {
    const entries = new Map<string, Entry>();
    let expired = 0;
    let error = 0;
    for (const name of readdirSync(this.root).filter(name => RECORD_NAME.test(name))) {
      let entry: Entry;
      try {
        entry = JSON.parse(this.read(name, 16 * 1024) ?? "null") as Entry;
        if (!entry || !/^[a-f0-9]{64}$/.test(entry.scope) || !Number.isSafeInteger(entry.date) || entry.date <= 0
          || (entry.text !== undefined && (!Number.isSafeInteger(entry.order) || typeof entry.text !== "string" || !entry.text.trim()
            || Buffer.byteLength(entry.text) > QUIET_INTAKE_MAX_TEXT_BYTES))) {
          throw new Error("Invalid quiet intake record");
        }
      } catch {
        this.remove(name);
        error++;
        continue;
      }
      if (entry.date <= this.now() - QUIET_INTAKE_TTL_SECONDS) {
        this.remove(name);
        if (entry.text !== undefined) expired++;
      } else {
        entries.set(name, entry);
      }
    }
    if (expired || error) this.addLosses({ expired, error });
    return entries;
  }

  async capture(messageId: number, date: number, text: string): Promise<void> {
    await retryQuietIntakeLock(() => this.captureOnce(messageId, date, text));
  }

  private captureOnce(messageId: number, date: number, text: string): void {
    if (Number.isSafeInteger(date) && date <= this.settings.activationSecond) return;
    this.withState(() => {
      const now = this.now();
      if (!Number.isSafeInteger(messageId) || messageId <= 0 || !Number.isSafeInteger(date)
        || date > now + 60 || Buffer.byteLength(text) > QUIET_INTAKE_MAX_TEXT_BYTES) {
        this.addLosses({ rejected: 1 });
        return;
      }
      if (date <= now - QUIET_INTAKE_TTL_SECONDS) {
        this.addLosses({ expired: 1 });
        return;
      }
      const name = `${digest(`${this.settings.chatId}:${messageId}`)}.json`;
      const entries = this.inspect();
      if (entries.has(name)) return;
      if ([...entries.values()].filter(entry => entry.scope === this.scope && entry.text !== undefined).length >= MAX_PENDING) {
        this.addLosses({ rejected: 1 });
        return;
      }
      if (entries.size >= MAX_RECORDS) {
        const inactive = [...entries].filter(([, entry]) => entry.scope !== this.scope)
          .sort(([, left], [, right]) => Number(left.text !== undefined) - Number(right.text !== undefined)
            || left.date - right.date)[0];
        if (!inactive || inactive[1].text !== undefined) this.addLosses({ rejected: 1 });
        if (!inactive) return;
        this.remove(inactive[0]);
      }
      this.put(name, { scope: this.scope, date, order: messageId, text });
    });
  }

  recordCaptureErrors(count: number): void {
    this.withState(() => this.addLosses({ error: count }));
  }

  cleanup(): void {
    this.withState(() => this.inspect());
  }

  observePoll(): void {
    this.withState(() => this.put("poll.json", {
      scope: this.scope, pid: process.pid, start: this.startToken,
    }));
  }

  pollMatches(): boolean {
    return this.isPollProcessAlive(this.withState(() => this.readPoll()));
  }

  private readPoll(): { scope: string; pid: number; start?: string } | undefined {
    const raw = this.read("poll.json", 256);
    return raw === undefined ? undefined : JSON.parse(raw);
  }

  private isPollProcessAlive(poll: ReturnType<QuietIntakeSpool["readPoll"]>): boolean {
    return !!(poll?.scope === this.scope && poll.start && Number.isSafeInteger(poll.pid) && poll.pid > 0
      && (poll.pid === process.pid ? this.startToken : inspectProcessStartToken(poll.pid)) === poll.start);
  }

  status() {
    const { poll, ...counts } = this.withState(() => {
      const entries = [...this.inspect().values()].filter(entry => entry.scope === this.scope);
      const pending = entries.filter(entry => entry.text !== undefined).length;
      return {
        poll: this.readPoll(), pending, settled: entries.length - pending,
        losses: this.losses(), lastReportedLosses: this.losses("last-losses.json"),
      };
    });
    return { ...counts, pollObserved: poll?.scope === this.scope, pollingProcessAlive: this.isPollProcessAlive(poll) };
  }

  withDigest<T>(action: () => Promise<T>): Promise<T> {
    const lock = this.lock("quiet-intake-digest");
    return (async () => {
      try { return await action(); }
      finally { lock.release(); }
    })();
  }

  snapshot(): QuietIntakeRecord[] {
    return this.withState(() => [...this.inspect()]
      .sort(([, a], [, b]) => a.date - b.date || (a.order ?? 0) - (b.order ?? 0))
      .flatMap(([name, entry]) => entry.scope === this.scope && entry.text !== undefined
        ? [{ id: name.slice(0, -5), date: entry.date, text: entry.text }]
        : []));
  }

  settle(records: readonly QuietIntakeRecord[], rejected = 0): void {
    return this.withState(() => {
      for (const record of records) {
        const name = `${record.id}.json`;
        const raw = this.read(name, 16 * 1024);
        if (raw === undefined) continue;
        const entry = JSON.parse(raw) as Entry;
        if (entry.scope === this.scope && entry.date === record.date && entry.text === record.text) {
          this.put(name, { scope: this.scope, date: entry.date });
        }
      }
      if (rejected > 0) this.addLosses({ rejected });
    });
  }

  reportLosses(): QuietIntakeLosses {
    return this.withState(() => {
      const losses = this.losses();
      if (LOSS_KEYS.some(key => losses[key] > 0)) {
        this.put("last-losses.json", losses);
        this.remove("losses.json");
      }
      return losses;
    });
  }
}
