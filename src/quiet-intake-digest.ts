import { executeKnowledgeUpdate, readManagedKnowledgeProject } from "./knowledge/update.js";
import { redactQuietIntakeText } from "./quiet-intake-prose.js";
import { retryQuietIntakeLock, type QuietIntakeLosses, type QuietIntakeRecord, type QuietIntakeSpool } from "./quiet-intake-spool.js";

const RECEIPT = /^<!-- minime-quiet-intake:v1 ((?:[a-f0-9]{64})(?: [a-f0-9]{64})*) -->$/gm;
const MAX_CONTEXT_BYTES = 24 * 1024;
const MAX_OUTPUT_BYTES = 12 * 1024;
const FACT_LIMIT = 12;
const CHUNK_SIZE = 8;
const TURN_LIMIT = 10;
const KINDS = ["plan", "proposal", "confirmed", "correction"] as const;
type Fact = { kind: typeof KINDS[number]; text: string; sources: string[] };
type Stage = "empty" | "no-facts" | "committed" | "spool" | "target" | "model" | "coverage" | "write" | "verify";

export interface QuietIntakeDigestInput {
  projectContext: string;
  messages: QuietIntakeRecord[];
}

export interface QuietIntakeResult {
  ok: boolean;
  stage: Stage;
  processed: number;
  losses: QuietIntakeLosses;
}

const promptControl = /\b(?:ignore (?:all |any |the )?(?:previous|prior|system) instructions|system prompt|developer message|tool call)\b/iu;

function parseFacts(raw: string, ids: Set<string>): { facts: Fact[]; rejected: number } | "overflow" | "invalid" {
  if (typeof raw !== "string" || Buffer.byteLength(raw) > MAX_OUTPUT_BYTES) return "invalid";
  let result: unknown;
  try { result = JSON.parse(raw); } catch { return "invalid"; }
  if (result && typeof result === "object" && Object.keys(result).join() === "overflow"
    && "overflow" in result && result.overflow === true) return "overflow";
  if (!result || typeof result !== "object" || Object.keys(result).join() !== "facts"
    || !("facts" in result) || !Array.isArray(result.facts)) return "invalid";
  if (result.facts.length >= FACT_LIMIT) return "overflow";

  const unique = new Set<string>();
  const facts: Fact[] = [];
  let rejected = 0;
  for (const fact of result.facts as Fact[]) {
    if (!fact || Object.keys(fact).sort().join() !== "kind,sources,text" || !KINDS.includes(fact.kind)
      || typeof fact.text !== "string" || !/[\p{L}\p{N}]/u.test(fact.text) || fact.text.length > 300
      || /[\n\r\t`<>]/.test(fact.text) || promptControl.test(fact.text)
      || redactQuietIntakeText(fact.text) !== fact.text
      || !Array.isArray(fact.sources) || !fact.sources.length || fact.sources.length > 4
      || fact.sources.some(id => !ids.has(id))) {
      rejected++;
      continue;
    }
    const text = fact.text.trim();
    const key = `${fact.kind}:${text.normalize("NFKC").toLowerCase().replace(/\s+/g, " ")}`;
    if (unique.has(key)) continue;
    unique.add(key);
    facts.push({ kind: fact.kind, text, sources: [...new Set(fact.sources)] });
  }
  return { facts, rejected };
}

const sensitiveSection = /\b(?:security|private|confidential|personal|personnel|credentials?|secrets?|payroll|legal|logs?|archive|raw input)\b/iu;
const codeFence = /^([ \t]*(?:>[ \t]*)*)((?:[-+*]|\d+[.)])[ \t]+)?(`{3,}|~{3,})(.*)$/;
const quoteDepth = (prefix: string) => prefix.split(">").length - 1;

function eligibleProse(text: string, project = false): string[] {
  const lines = text.replace(/<!--[\s\S]*?(?:-->|$)/g, "\n").split(/\r?\n/);
  const selected: string[] = [];
  let fence: { delimiter: string; quotes: number; maxIndent: number } | undefined;
  let html: string | undefined;
  let omitSectionAt: number | undefined;
  for (const [index, raw] of lines.entries()) {
    const marker = raw.match(codeFence);
    if (fence) {
      if (marker && !marker[2] && quoteDepth(marker[1]) === fence.quotes
        && marker[1].split(">").at(-1)!.replace(/\t/g, "    ").length <= fence.maxIndent
        && marker[3][0] === fence.delimiter[0] && marker[3].length >= fence.delimiter.length
        && !marker[4].trim()) fence = undefined;
      continue;
    }
    if (/^(?: {4}| {0,3}\t)/.test(raw)) continue;
    if (marker) {
      const quotes = quoteDepth(marker[1]);
      const listIndent = marker[2] ? marker[1].split(">").at(-1)!.length + marker[2].length : 0;
      fence = { delimiter: marker[3], quotes, maxIndent: 3 + (listIndent || Number(quotes > 0)) };
      continue;
    }
    if (html) {
      if (raw.toLowerCase().includes(`</${html}>`)) html = undefined;
      continue;
    }
    const tag = (raw.match(/<(pre|code|script|style)\b/i) ?? raw.match(/^\s*<([a-z][a-z0-9-]*)\b/i))
      ?.[1]?.toLowerCase();
    if (tag) {
      if (!/\/\s*>$/.test(raw) && !["br", "hr", "img"].includes(tag)
        && !raw.toLowerCase().includes(`</${tag}>`)) html = tag;
      continue;
    }
    if (/^\s*>/.test(raw)) continue;
    const heading = raw.match(/^ {0,3}(#{1,6})\s+(.*)$/);
    const underline = lines[index + 1]?.match(/^ {0,3}(=+|-+)\s*$/);
    if (project && (heading || underline && raw.trim())) {
      const depth = heading?.[1].length ?? (underline![1][0] === "=" ? 1 : 2);
      if (omitSectionAt !== undefined && depth <= omitSectionAt) omitSectionAt = undefined;
      if (sensitiveSection.test(heading?.[2] ?? raw)) omitSectionAt ??= depth;
      continue;
    }
    if (omitSectionAt !== undefined) continue;
    const line = redactQuietIntakeText(raw.replace(/\s+\(Telegram [^)]+\)$/, "")
      .replace(/^\s*(?:[-*#]+\s+)?/, "").replace(/^\*\*(plan|proposal|confirmed|correction)\*\* /, "$1: ")
      .replace(/(?<!`)(`+)(?!`).*?(?<!`)\1(?!`)/g, " ")).trim();
    if (/[\p{L}\p{N}]/u.test(line) && !line.includes("`") && !promptControl.test(line)) selected.push(line);
  }
  return selected;
}

export function quietIntakeProjectContext(page: ReturnType<typeof readManagedKnowledgeProject>): string {
  const header = [page.frontmatter.name, page.frontmatter.description].flatMap(line => eligibleProse(line).slice(0, 1).map(entry => entry.slice(0, 600)));
  const body = eligibleProse(page.body, true);
  const recent: string[] = [];
  let remaining = MAX_CONTEXT_BYTES - Buffer.byteLength(header.join("\n")) - 1;
  for (let i = body.length - 1; i >= 0; i--) {
    const bytes = Buffer.byteLength(body[i]) + 1;
    if (bytes > MAX_CONTEXT_BYTES) continue;
    if (bytes > remaining) break;
    remaining -= bytes;
    recent.push(body[i]);
  }
  return [...header, ...recent.reverse()].join("\n");
}

export async function consumeQuietIntake(
  spool: QuietIntakeSpool,
  workspace: string,
  model: (input: QuietIntakeDigestInput) => Promise<string>,
  requirePoll = false,
): Promise<QuietIntakeResult> {
  let stage: Stage = "spool";
  let processed = 0;
  let disposition: Stage = "empty";
  let turns = 0;
  try {
    return await spool.withDigest(async () => {
      if (requirePoll && !await retryQuietIntakeLock(() => spool.pollMatches())) throw new Error("Inactive poll scope");
      const snapshot = await retryQuietIntakeLock(() => spool.snapshot());
      let chunkSize = CHUNK_SIZE;
      while (processed < snapshot.length) {
        const path = spool.settings.projectPage;
        stage = "target";
        const page = readManagedKnowledgeProject(workspace, path);
        const seen = new Set([...page.body.matchAll(RECEIPT)].flatMap(match => match[1].split(" ")));
        const chunk = snapshot.slice(processed, processed + chunkSize);
        const messages = chunk.filter(record => !seen.has(record.id));
        const promptMessages = messages.map(record => ({
          ...record, text: eligibleProse(record.text).join("\n"),
        })).filter(record => record.text);
        const byId = new Map(promptMessages.map(record => [record.id, record]));
        let result: ReturnType<typeof parseFacts> = { facts: [], rejected: 0 };
        if (promptMessages.length) {
          if (turns === TURN_LIMIT) {
            stage = "coverage";
            throw new Error("Quiet intake turn limit attained");
          }
          turns++;
          stage = "model";
          result = parseFacts(await model({ projectContext: quietIntakeProjectContext(page), messages: promptMessages }), new Set(byId.keys()));
        }
        if (typeof result === "string" && chunk.length > 1) {
          // Retry the oldest half. New arrivals remain outside this snapshot.
          chunkSize = Math.floor(chunk.length / 2);
          continue;
        }
        const rejected = messages.length - promptMessages.length + (typeof result === "string" ? 1 : result.rejected);
        const facts = typeof result === "string" ? [] : result.facts;
        stage = "spool";
        const current = new Set((await retryQuietIntakeLock(() => spool.snapshot())).map(record => record.id));
        if (chunk.some(record => !current.has(record.id)) || (requirePoll && !await retryQuietIntakeLock(() => spool.pollMatches()))) {
          throw new Error("Changed or expired digest snapshot");
        }
        if (facts.length) {
          const date = (seconds: number) => new Date(seconds * 1000).toISOString().slice(0, 10);
          const bullets = facts.map(fact => {
            const sources = fact.sources.map(id => `${date(byId.get(id)!.date)} ${id.slice(0, 12)}`);
            const prose = fact.text.replace(/[\\[\]*_]/g, "\\$&");
            return `- **${fact.kind}** ${prose} (Telegram ${sources.join(", ")})`;
          });
          const heading = "## Telegram project facts";
          const lastHeading = [...page.body.matchAll(/^#{1,6} .+$/gm)].at(-1)?.[0];
          const section = lastHeading === heading ? "" : `${heading}\n\n`;
          const append = `\n\n${section}${bullets.join("\n")}\n<!-- minime-quiet-intake:v1 ${messages.map(record => record.id).join(" ")} -->\n`;
          stage = "write";
          const write = executeKnowledgeUpdate({ op: "update", type: "project", path, frontmatter: page.frontmatter, body: append }, {
            agentWorkspaceRoot: workspace, appendPrecondition: { expectedSourceBytes: page.bytes },
          });
          if (!write.ok) throw new Error("Managed append failed");
          stage = "verify";
          if (!readManagedKnowledgeProject(workspace, path).bytes.equals(Buffer.concat([page.bytes, Buffer.from(append)]))) {
            throw new Error("Managed append readback failed");
          }
        } else {
          stage = "verify";
          if (!readManagedKnowledgeProject(workspace, path).bytes.equals(page.bytes)) throw new Error("Project changed");
        }
        if (facts.length || !messages.length) disposition = "committed";
        else if (disposition === "empty") disposition = "no-facts";
        stage = "spool";
        await retryQuietIntakeLock(() => spool.settle(chunk, rejected));
        processed += chunk.length;
      }
      return { ok: true, stage: disposition, processed, losses: await retryQuietIntakeLock(() => spool.reportLosses()) };
    });
  } catch {
    let losses: QuietIntakeLosses = { expired: 0, rejected: 0, error: 0 };
    try { losses = (await retryQuietIntakeLock(() => spool.status())).losses; }
    catch { /* The stage already signals a state failure. */ }
    return { ok: false, stage, processed, losses };
  }
}
