import { executeKnowledgeUpdate, readManagedKnowledgeProject } from "./knowledge/update.js";
import { type QuietIntakeLosses, type QuietIntakeRecord, type QuietIntakeSpool } from "./quiet-intake-spool.js";

const RECEIPT = /^<!-- minime-quiet-intake:v1 ((?:[a-f0-9]{64})(?: [a-f0-9]{64})*) -->$/gm;
const MAX_CONTEXT_BYTES = 24 * 1024;
const MAX_OUTPUT_BYTES = 12 * 1024;
const KINDS = ["plan", "proposal", "confirmed", "correction"] as const;
type Fact = { kind: typeof KINDS[number]; text: string; sources: string[] };
type Stage = "empty" | "no-facts" | "committed" | "spool" | "target" | "model" | "response" | "write" | "verify";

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

function parseFacts(raw: string, ids: Set<string>): Fact[] {
  if (typeof raw !== "string" || Buffer.byteLength(raw) > MAX_OUTPUT_BYTES) throw new Error("Invalid digest response");
  const result: unknown = JSON.parse(raw);
  if (!result || typeof result !== "object" || Object.keys(result).join() !== "facts"
    || !("facts" in result) || !Array.isArray(result.facts) || result.facts.length > 12) {
    throw new Error("Invalid digest response");
  }
  const unique = new Set<string>();
  return result.facts.map((fact: Fact) => {
    if (!fact || Object.keys(fact).sort().join() !== "kind,sources,text" || !KINDS.includes(fact.kind)
      || typeof fact.text !== "string" || fact.text !== fact.text.trim() || fact.text.length < 10
      || fact.text.length > 300 || unsafeProse.test(fact.text) || controlProse.test(fact.text)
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

export function quietIntakeProjectContext(page: ReturnType<typeof readManagedKnowledgeProject>): string {
  const body = page.body.replace(RECEIPT, "")
    .replace(/^[ \t]*```[^\n]*\n[\s\S]*?^[ \t]*```[^\n]*$/gm, "")
    .replace(/^[ \t]*~~~[^\n]*\n[\s\S]*?^[ \t]*~~~[^\n]*$/gm, "")
    .replace(/<!--[\s\S]*?-->/g, "");
  const context = [page.frontmatter.name, page.frontmatter.description, ...body.split("\n")
    .map(line => line.replace(/\s+\(Telegram [^)]+\)$/, "").replace(/^\s*(?:[-*#]+\s+)?/, "")
      .replace(/^\*\*(plan|proposal|confirmed|correction)\*\* /, "$1: "))
    .filter(line => !line || !unsafeProse.test(line))].join("\n").trim();
  if (Buffer.byteLength(context) > MAX_CONTEXT_BYTES) throw new Error("Quiet intake project context exceeds limit");
  return context;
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
        const raw = await model({ projectContext, messages });
        stage = "response";
        const byId = new Map(messages.map(record => [record.id, record]));
        const facts = parseFacts(raw, new Set(byId.keys()));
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
          const append = `\n\n${bullets.join("\n")}\n<!-- minime-quiet-intake:v1 ${messages.map(record => record.id).join(" ")} -->\n`;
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
