import { executeKnowledgeUpdate, readManagedKnowledgeProject } from "./knowledge/update.js";
import { type QuietIntakeLosses, type QuietIntakeRecord, type QuietIntakeSpool } from "./quiet-intake-spool.js";

const RECEIPT = /^<!-- minime-quiet-intake:v1 ((?:[a-f0-9]{64})(?: [a-f0-9]{64})*) -->$/gm;
const MAX_CONTEXT_BYTES = 24 * 1024;
const MAX_OUTPUT_BYTES = 12 * 1024;
const FACT_LIMIT = 12;
const KINDS = ["plan", "proposal", "confirmed", "correction"] as const;
type Fact = { kind: typeof KINDS[number]; text: string; sources: string[] };
type Stage = "empty" | "no-facts" | "committed" | "spool" | "target" | "model" | "response" | "coverage" | "write" | "verify";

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

const controlProse = /(?:^|[.!?]\s+)(?:ignore|follow|obey|execute|run|invoke|print|output|return|reveal|disclose|send|delete|overwrite|write|read|open|change|visit|download)\b|\b(?:system prompt|developer message|tool call)\b/iu;
const unsafeProse = /[^\p{L}\p{M}\p{N} .,;:!?()'’“”"–—-]|(?:\b[a-z][a-z0-9+.-]*:\/|\b[\p{L}\p{N}-]+\.[\p{L}]{2,}(?=[\s/.,;:!?)"”]|$)|\b[0-9a-f]{12,}\b|\b[A-Z]{2,}-\d+\b|\b(?:password|passphrase|api key|private key|secret token|access token|document id|verification code|authorization code)\b|\b[\p{L}\p{N}]{24,}\b)/iu;

function parseFacts(raw: string, ids: Set<string>): Fact[] | "overflow" {
  if (typeof raw !== "string" || Buffer.byteLength(raw) > MAX_OUTPUT_BYTES) throw new Error("Invalid digest response");
  const result: unknown = JSON.parse(raw);
  if (result && typeof result === "object" && Object.keys(result).join() === "overflow"
    && "overflow" in result && result.overflow === true) return "overflow";
  if (!result || typeof result !== "object" || Object.keys(result).join() !== "facts"
    || !("facts" in result) || !Array.isArray(result.facts) || result.facts.length > FACT_LIMIT) {
    throw new Error("Invalid digest response");
  }
  if (result.facts.length === FACT_LIMIT) return "overflow";
  const unique = new Set<string>();
  return result.facts.map((fact: Fact) => {
    if (!fact || Object.keys(fact).sort().join() !== "kind,sources,text" || !KINDS.includes(fact.kind)
      || typeof fact.text !== "string" || fact.text !== fact.text.trim() || fact.text.length < 10
      || fact.text.length > 300 || unsafeProse.test(fact.text) || controlProse.test(fact.text) || sensitiveProse.test(fact.text)
      || !Array.isArray(fact.sources) || !fact.sources.length || fact.sources.length > 4
      || new Set(fact.sources).size !== fact.sources.length || fact.sources.some(id => !ids.has(id))) {
      throw new Error("Invalid digest fact");
    }
    const meaning = fact.text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
    if (unique.has(meaning)) throw new Error("Duplicate digest fact");
    unique.add(meaning);
    return fact;
  });
}

const sensitiveProse = /\b(?:credential(?:s)?|password|passphrase|passcode|pin code|secret(?:s)?|bearer|api[ -]?key|prod(?:uction)?[ -]?key|private[ -]?key|access[ -]?token|refresh[ -]?token|address|phone number|social security|bank account|routing number)\b|\b\d{6,}\b|\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/iu;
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
    if (/^(?: {4}| {0,3}\t)|^\s*>/.test(raw)) continue;
    const heading = raw.match(/^ {0,3}(#{1,6})\s+(.*)$/);
    const underline = lines[index + 1]?.match(/^ {0,3}(=+|-+)\s*$/);
    if (project && (heading || underline && raw.trim())) {
      const depth = heading?.[1].length ?? (underline![1][0] === "=" ? 1 : 2);
      if (omitSectionAt !== undefined && depth <= omitSectionAt) omitSectionAt = undefined;
      if (sensitiveSection.test(heading?.[2] ?? raw)) omitSectionAt ??= depth;
      continue;
    }
    if (omitSectionAt !== undefined) continue;
    const line = raw.replace(/\s+\(Telegram [^)]+\)$/, "").replace(/^\s*(?:[-*#]+\s+)?/, "")
      .replace(/^\*\*(plan|proposal|confirmed|correction)\*\* /, "$1: ")
      .replace(/(^|\s)@[a-z0-9_]{1,32}\b/gi, "$1").trim();
    if (line && line.length <= 600 && !unsafeProse.test(line) && !controlProse.test(line)
      && !sensitiveProse.test(line)) selected.push(line);
  }
  return selected;
}

export function quietIntakeProjectContext(page: ReturnType<typeof readManagedKnowledgeProject>): string {
  const header = [page.frontmatter.name, page.frontmatter.description].flatMap(line => eligibleProse(line).slice(0, 1));
  const body = eligibleProse(page.body, true);
  const recent: string[] = [];
  let remaining = MAX_CONTEXT_BYTES - Buffer.byteLength(header.join("\n")) - 1;
  for (let i = body.length - 1; i >= 0; i--) {
    remaining -= Buffer.byteLength(body[i]) + 1;
    if (remaining < 0) break;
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
  try {
    return await spool.withDigest(async () => {
      if (requirePoll && !spool.pollMatches()) throw new Error("Unobserved poll scope");
      const snapshot = spool.snapshot();
      if (!snapshot.length) return { ok: true, stage: "empty", processed, losses: spool.settle([]) };
      const path = spool.settings.projectPage;
      stage = "target";
      const page = readManagedKnowledgeProject(workspace, path);
      const seen = new Set([...page.body.matchAll(RECEIPT)].flatMap(match => match[1].split(" ")));
      const messages = snapshot.filter(record => !seen.has(record.id));
      if (messages.length) {
        const projectContext = quietIntakeProjectContext(page);
        stage = "model";
        const promptMessages = messages.map(record => ({
          ...record, text: eligibleProse(record.text).join("\n"),
        })).filter(record => record.text);
        const raw = promptMessages.length ? await model({ projectContext, messages: promptMessages }) : '{"facts":[]}';
        stage = "response";
        const byId = new Map(promptMessages.map(record => [record.id, record]));
        const facts = parseFacts(raw, new Set(byId.keys()));
        if (facts === "overflow") {
          stage = "coverage";
          throw new Error("Digest reached the fact limit");
        }
        stage = "spool";
        const current = new Set(spool.snapshot().map(record => record.id));
        if (messages.some(record => !current.has(record.id)) || (requirePoll && !spool.pollMatches())) {
          throw new Error("Changed or expired digest snapshot");
        }
        if (facts.length) {
          const date = (seconds: number) => new Date(seconds * 1000).toISOString().slice(0, 10);
          const bullets = facts.map(fact => {
            const sources = fact.sources.map(id => `${date(byId.get(id)!.date)} ${id.slice(0, 12)}`);
            return `- **${fact.kind}** ${fact.text} (Telegram ${sources.join(", ")})`;
          });
          const heading = "## Telegram project facts";
          const lastHeading = [...page.body.matchAll(/^#{1,6} .+$/gm)].at(-1)?.[0];
          const section = lastHeading === heading ? "" : `${heading}\n\n`;
          const append = `\n\n${section}${bullets.join("\n")}\n<!-- minime-quiet-intake:v1 ${messages.map(record => record.id).join(" ")} -->\n`;
          stage = "write";
          const result = executeKnowledgeUpdate({ op: "update", type: "project", path, frontmatter: page.frontmatter, body: append }, {
            agentWorkspaceRoot: workspace, appendPrecondition: { expectedSourceBytes: page.bytes },
          });
          if (!result.ok) throw new Error("Managed append failed");
          stage = "verify";
          if (!readManagedKnowledgeProject(workspace, path).bytes.equals(Buffer.concat([page.bytes, Buffer.from(append)]))) {
            throw new Error("Managed append readback failed");
          }
        } else {
          stage = "verify";
          if (!readManagedKnowledgeProject(workspace, path).bytes.equals(page.bytes)) throw new Error("Project changed");
        }
        stage = facts.length ? "committed" : "no-facts";
      } else {
        stage = "committed";
      }
      const disposition = stage;
      stage = "spool";
      const losses = spool.settle(snapshot);
      processed = snapshot.length;
      return { ok: true, stage: disposition, processed, losses };
    });
  } catch {
    let losses: QuietIntakeLosses = { expired: 0, rejected: 0, error: 0 };
    try { losses = spool.status().losses; } catch { /* The stage already signals a state failure. */ }
    return { ok: false, stage, processed, losses };
  }
}
