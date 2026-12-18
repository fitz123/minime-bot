# minime-bot

minime-bot is the public npm package repository for a Telegram and Discord
multi-agent bot runtime backed by Pi/Codex sessions.

The package owns runtime TypeScript, packaging scripts, and Pi extension source.
It does not bundle a private control workspace, production config, chat IDs,
private agent memory, or local runtime state.

The package uses four separate roots:

- The control/app workspace contains `config.yaml`, `crons.yaml`, runtime state,
  logs, media, and global secret-file references.
- The agent workspace is the project or context tree operated on by Pi/Codex,
  Knowledge v2, and guard checks.
- The package source checkout is this repository.
- The package runtime install is a built npm install that loads artifacts from
  `dist/`.

The workspace environment contract is a hard cut to canonical names. Config and
workspace commands read only `MINIME_CONTROL_WORKSPACE_ROOT` when `--workspace`
is omitted; Knowledge commands and Pi child processes use
`MINIME_AGENT_WORKSPACE_ROOT` for agent context. Ambiguous pre-cut workspace env
names are intentionally ignored and are not passed to Pi children.

## Package CLI

Build the package before running the compiled CLI from this checkout:

```bash
npm ci
npm run build
node dist/cli.js --help
```

The installed package exposes the same binary:

```bash
minime-bot --help
minime-bot config validate --workspace /path/to/workspace
minime-bot workspace validate --workspace /path/to/workspace
```

Knowledge commands operate on an agent workspace, not the control workspace:

```bash
minime-bot knowledge search --workspace /path/to/agent-workspace --query "runtime notes" --scope default --max-results 10 --json
minime-bot knowledge get --workspace /path/to/agent-workspace --path wiki/pages/project/runtime.md --from 1 --lines 20
minime-bot knowledge update --workspace /path/to/agent-workspace --op upsert --type project --slug runtime --frontmatter '{"name":"Runtime","description":"Runtime notes","type":"project"}' --body-file /path/to/body.md --json
minime-bot knowledge update --workspace /path/to/agent-workspace --op archive --path wiki/pages/project/history/issue-123-2026-05-01.md --json
minime-bot knowledge update --workspace /path/to/agent-workspace --op restore --path wiki/pages/project/history/issue-123-2026-05-01.md --json
minime-bot knowledge sync --workspace /path/to/agent-workspace --json
minime-bot knowledge maintain --workspace /path/to/agent-workspace --closed-issues '[123,456]' --json --report artifacts/knowledge-maintenance/latest.json
minime-bot knowledge migrate --workspace /path/to/agent-workspace --dry-run --report /path/to/report.json --json
minime-bot knowledge migrate --workspace /path/to/agent-workspace --apply --allow-dirty --report /path/to/report.json --json
```

Knowledge search accepts up to five optional reformulations (`variants` in the native tool; repeat `--variant "thermal control"` in the CLI), each at most 500 characters. Keep the required original query and exact IDs/names; supply useful synonyms, paraphrases or Russian/English equivalents in the same call. Matching uses whole words, without stemming or prefix matching; include plural or inflected forms as same-call variants when needed. Whitespace is trimmed and normalized duplicate queries are ignored. Search ranks partial token matches and merges documents across variants; catalog matches use individual lines. Results are candidates, not evidence of an answer or of absence. Read relevant sources with `knowledge_get` and check freshness and authority before making claims. Searches read Markdown afresh on every call.

`rank` is the authoritative result ordering. `score` is mode-dependent (single-list relevance or multi-list fusion), not confidence; exact identity priority can place a lower raw score ahead of a higher one.

Knowledge commands do not load config secrets. `search` reads the curated corpus
by default (`wiki/index.md` and `wiki/pages/**/*.md` in v2, or `MEMORY.md` and
`memory/auto/**/*.md` in legacy workspaces). `--scope default` and `--scope auto`
both select that curated corpus. Use `--scope diary` for narrative history and
`--scope all` when both curated pages and diary chronology are needed. If
`--workspace` is omitted, knowledge commands use
`MINIME_AGENT_WORKSPACE_ROOT`; config and workspace commands use
`MINIME_CONTROL_WORKSPACE_ROOT`.

`update` is the durable Knowledge v2 write path; direct Pi writes to managed v2
wiki paths are blocked when first-party Pi extensions are enabled. Its
`create`, `update`, and `upsert` operations use the page write payload shown
above. `archive` and `restore` instead accept only `--op` and the original
managed `--path`; they do not accept type, slug, frontmatter, or body flags.
`sync` is the separate committed-history path for reconciling local `main` with
`origin/main`; it does not accept force, dirty-worktree, rebase, or other
destructive escape options.
Migration is dry-run by default. `--apply` writes planned files only when the
agent workspace has a clean git worktree and no blocking review items;
`--allow-dirty` bypasses only the git cleanliness gate after operator review.
Migration writes or copies files, does not delete legacy sources, and
`--report` writes the JSON response.
Dry-runs skip catalog-only legacy memory indexes and report known active
runtime docs or package/domain trees as nonblocking `out_of_scope` review items.
Pre-v2 `wiki/schema.md`, `wiki/index.md`, `wiki/log.md`, and existing
`wiki/issues.md` controls are archived under `artifacts/legacy/wiki/` before
replacement or pending-review writes are planned. Secret-bearing legacy
`memory/auto` pages and unsafe controls still block migration; secret-bearing
`memory/diary` entries are omitted and reported as nonblocking
`secret_diary_omitted` review items.
If a planned wiki page target disagrees with page frontmatter type, migration
emits a blocking `type_review` item, omits that unsafe page write, still writes
the dry-run report, and keeps `--apply` blocked until review.

The package also exposes a quota sampler for Prometheus textfile collectors:

```bash
minime-codex-quota-sampler --workspace /path/to/workspace --textfile-dir /path/to/textfiles
```

Interactive RPC sessions, cron runs, subagents, and ask-agent children resolve
the package-owned Pi 1.10.0 entrypoints and execute them with Node. They never
fall back to a global `pi` from `PATH`; a missing packaged entrypoint fails
explicitly. Startup logs report only the expected version, entrypoint kind, and
mismatch state, without exposing the resolved host path.

The runtime dependency contract pins all four package-owned Pi packages to
1.10.0 and grammY to 1.46.0 (`@grammyjs/types` 5.0.0). Pi owns the bounded
summarization retry, including transient WebSocket recovery; Minime treats its
retry records as stream activity and does not add a second compaction retry.
`agent_settled` remains the accepted-turn terminal boundary. In primary
interactive sessions, a reasoning-only `stopReason=length` outcome without
visible text continues automatically after successful threshold compaction
through a hidden follow-up. If compaction produces no meaningful continuation
outcome, Minime returns a specific length-limit error. Cron, subagent-child, and
ask-agent-child sessions do not load this continuation wrapper.

Codex Fast priority requests are available through an explicit agent/exact-model
opt-in and per-thread `/fast` controls; preferences start off. See
[scoped Codex Fast](docs/codex-fast.md) for commands, isolation, existing-tier
precedence, and the offline installed-package verifier.

Other direct dependency targets are discord.js 14.27.0, p-queue 9.3.3,
typebox 1.3.34, yaml 2.9.1, tsx 4.23.15, and @types/node 26.6.3. Already-current
auto-retry 2.0.2, jiti 2.7.0, and prom-client 15.1.3 remain unchanged. The
manifest retains its exact pins and compatible ranges; the lockfile records
the installed versions. The Node minimum remains 22.19.0.

TypeScript stays on 6.0.3, the latest compatible stable compiler.
`scripts/build-package-artifacts.mjs` uses its root compiler API, including
`transpileModule`, to generate the packaged Pi extension wrappers. TypeScript
7.0.2 exports only version metadata at the package root and lacks that API;
adopting its new API would require a separate build-tool migration.

Pi's OpenAI catalog reports a 272K (272,000-token) context window for the
supported GPT-5.6 models. Earlier compaction at that boundary is expected and
Minime does not override the model metadata.

Telegram textual agent answers use native `sendRichMessage`, including short
paragraphs. Headings, prose, literal code, placeholders and inline outbox photos
share one message where their encodings and limits permit; larger answers split
into bounded native messages. Commands, terminal errors, service notices,
Discord output and unconsumed standalone attachments retain ordinary delivery.
See [Telegram rich agent answers](docs/telegram-rich-messages.md) for the inline
photo contract, literal handling, incoming vision inputs and limits.

Primary can enable [quiet intake](docs/quiet-intake.md) for one Telegram group
and one existing private Knowledge project.

In Telegram DMs, text-only native `sendRichMessageDraft` previews use one stable
nonzero draft ID. They show the latest bounded source blocks, retaining source
fence context when displaying a code tail. Identical projected previews are
deduplicated; quiet tool gaps refresh the visible draft every 15 seconds.
Network delays or client quirks can still allow drafts to expire. The configured
periodic typing indicator remains active when drafts fail or are rate-limited.
Native draft requests bypass automatic transport retries; the existing scheduler
handles rate-limit feedback. Rich draft or final errors do not trigger an
ordinary-message fallback.

Draft publication is held while trimmed output could still be the leading
`NO_REPLY` sentinel; disambiguated text such as `NO_REPLY_EXTRA` streams normally.
Completed leading or trailing sentinel responses suppress final text and outbox
dispatch. At settlement, future cosmetic draft work stops and the in-flight
request gets up to three seconds to finish before a hung request is aborted.
Final delivery follows that bounded wait. Final requests retain existing bounded
transport retries and their delivery ambiguity; later-chunk failures can leave
partial delivery. This is not an exactly-once transport guarantee.

The quota sampler reads `GET https://chatgpt.com/backend-api/wham/usage`
with the existing Pi OAuth; it sends no inference and launches no Pi child.
The former `--model`, `--prompt`, `--pi-bin` and `--sampler-cwd` options remain
accepted and ignored, as do their former environment settings. `--dry-run`
prints the resolved configuration without resolving OAuth or making a request.

## Control Workspace

Runtime config and agent workspace files live outside this package in a control
workspace. Select it explicitly with `--workspace`:

```bash
minime-bot workspace validate --workspace test-fixtures/minimal-workspace
```

For long-running services, set `MINIME_CONTROL_WORKSPACE_ROOT` instead:

```bash
MINIME_CONTROL_WORKSPACE_ROOT=/path/to/workspace minime-bot workspace validate
```

By default, the workspace provides:

- `config.yaml` for agents, Telegram bindings, Discord bindings, and secrets
  references.
- `config.local.yaml` for local overrides when present.
- `crons.yaml` for scheduled prompts when present.
- `data/`, `.tmp/`, logs, and media locations used by runtime state.

### Second ordinary deployment

Primary and a reserve deployment are two instances of the same ordinary
`minime-bot` product from the same package release. They use one canonical
configuration source and the same live agent context; the reserve is not a
separate worker or product. Set `MINIME_CONFIG_PATH` to the same canonical
`config.yaml` for both processes. When either process uses an instance overlay,
every canonical `agents.<id>.workspaceCwd` must be absolute, and both processes
must read the same absolute path directly. A shared configuration or context
change is therefore made once: there is no second behavioral configuration and
no manual or automatic synchronization step.

Give each process its own writable roots and runtime identity:

```sh
MINIME_CONFIG_PATH=/path/to/canonical/config.yaml
MINIME_CONTROL_WORKSPACE_ROOT=/path/to/deployment/control
MINIME_INSTANCE_CONFIG_PATH=/path/to/deployment/instance.yaml
PI_CODING_AGENT_SESSION_DIR=/path/to/deployment/pi-sessions
MINIME_MEDIA_ROOT=/path/to/deployment/media
ECHO_DIR_BASE=/path/to/deployment/echo
LOG_DIR=/path/to/deployment/logs
CRON_HEALTH_TEXTFILE_DIR=/path/to/deployment/cron-health
MINIME_BOT_SLOT=reserve
```

Use different values for every deployment-owned path and slot. The distinct
control roots isolate bot session stores and `.tmp` runtime state; the other
roots isolate Pi transcripts, media, echo input, logs, and cron-health
textfiles. Overlay-enabled deployments still read persona, Knowledge, rules,
and other context from the canonical agent workspace, but write generated
context and persona artifacts beneath their own control roots. With no
instance overlay, relative `workspaceCwd` values and the existing artifact
location under the agent workspace remain unchanged.

The instance file is an allowlisted identity overlay. A canonical Telegram
binding needs a unique label; the overlay may change only that binding's
`chatId` and `topicId`, while preserving its agent, kind, routing, mention,
voice, typing, and topic behavior. Give each deployment a distinct Telegram
token and DM identity and, when metrics are enabled, a distinct port:

```yaml
secrets:
  sopsFile: /path/to/deployment/secrets.enc.yaml
telegramTokenSopsKey: telegram.token
bindingIdentityOverrides:
  operator-dm:
    chatId: <deployment-chat-id>
    topicId: <deployment-topic-id>
metricsPort: <deployment-metrics-port>
```

`topicId` is optional. The overlay may also carry deployment delivery IDs,
metrics host, the complete `triggerInput` section described below, and the
`collaboration` socket configuration and `privateTopics` policy. It
cannot override agents, models, thinking, prompts, session defaults,
extensions, logging behavior, raw bindings, or `workspaceCwd`. Exact
`discord: false` is the sole Discord entry allowed. Add it when the canonical
Discord identity belongs to Primary: it disables the inherited transport for
that deployment so two processes do not share one Discord application
identity. This is transport-identity isolation only; the canonical Discord
configuration remains unchanged for Primary, the deployment remains the same
full ordinary product, and Discord tokens, bindings, copied configuration, or
nested overrides are not allowed in the overlay.

### Minimal local trigger input

The optional trigger input runs inside the ordinary bot process and is disabled
when `triggerInput` is absent. Configure one loopback listener, exactly one
bearer source, and a Telegram destination that resolves to an existing binding:

```yaml
triggerInput:
  port: 9466
  host: 127.0.0.1
  path: /trigger
  bearerSopsKey: triggerInput.bearer
  chatId: <deployment-chat-id>
  threadId: <optional-topic-id>
```

`host` defaults to `127.0.0.1` and accepts only loopback; `path` defaults to
`/trigger`. `bearerEnv` may replace `bearerSopsKey`, but exactly one is
required. The resolved bearer must contain 16–8,192 printable ASCII bytes. An
enabled input also requires a resolved Telegram token and matching binding, so
partial routing fails at startup.

Send `POST <path>` with `Authorization: Bearer <credential>`,
`Content-Type: application/json`, and exactly these payload fields:

```json
{"source":"alertmanager","text":"bounded human-readable evidence"}
```

`source` is a 1–32 character lowercase ASCII slug using letters, digits, and
hyphens. `text` is non-empty and limited to 4,096 UTF-16 units; the complete
request body is limited to 16 KiB. The input frames the evidence and calls the
existing ordinary `MessageQueue` once, using the binding's agent and persistent
agent session. It does not parse source-specific schemas.

Responses contain only a status word: `202` means accepted by the ordinary
queue; `429` means saturated or shutting down; `400`, `401`, `404`, `405`,
`413`, and `415` cover malformed input, bearer rejection, path, method, body
size, and content type. There are no trigger IDs, persistence, separate queue,
retry or custody state, lifecycle, status/result API, authorization policy, or
reporting surface. Sources retain their own delivery and retry semantics.

### Codex web search and direct URL workflows

The package registers one model-facing `web_search` tool. Its wrapper obtains
the refreshed OAuth credential and active `openai-codex` model from Pi's model
registry for each attempt, then sends bounded requests to the fixed Codex
subscription Responses endpoint. Timeout, rate-limit, transport/5xx, and
invalid provider-response failures retry with `Retry-After` or jittered
exponential backoff for at most ten minutes. Caller cancellation stops the
request or backoff immediately. The tool does not read `OPENAI_API_KEY`, accept
a configurable endpoint, switch or fall back to another provider, or apply a
package-specific concurrency limit or search quota.

Interactive sessions, cron runs, package subagents, and ask-agent children each
load the canonical `dist/extensions/pi/web-tools.js` wrapper once.
Dynamic-workflow sessions inherit the same globally deployed wrapper.
Search-only bundled roles keep `web_search` without receiving Bash.

Search queries pass a bounded content-safety check before leaving the host.
Responses expose bounded answer text, citations, web-action metadata, response
identity, and token usage when Codex supplies them. Terminal failures and
ten-minute retry exhaustion return only the last fixed classification without
provider bodies, raw headers, query text, or credentials; the caller owns any
alternative after that boundary.

Direct URL reading and browser interaction are deliberately outside the package
tool. On macOS, install the official `agent-browser` Homebrew formula globally.
The `read` command requires version 0.30.0 or newer, and browser interaction
requires the one-time Chrome for Testing installation:

```bash
brew install agent-browser
agent-browser install
agent-browser --version
agent-browser doctor
```

Treat `agent-browser` upgrades as manual, planned host maintenance. Upgrade the
Homebrew formula intentionally, rerun the doctor check, and do not use
`brew pin`:

```bash
brew upgrade agent-browser
agent-browser doctor
```

Bash-capable full agents then use the host-installed CLI:

```bash
agent-browser skills get core --full
agent-browser read https://example.com
agent-browser open https://example.com
agent-browser snapshot
agent-browser close
```

Roles without Bash remain search-only. Codex subscription limits continue to be
reported by the package quota sampler and `/status`; there is no separate
provider credit monitor, incident outbox, billing path, or provider-specific
Prometheus metric family for web search.

### Cron delivery targets

Each cron may set `deliveryChatId` and, when needed, `deliveryThreadId` in its
cron definition. When `deliveryChatId` is omitted, the runner uses the top-level
`defaultDeliveryChatId`; `defaultDeliveryThreadId` is inherited only when the
cron targets that default chat. A cron-level thread always takes precedence.
Set top-level `adminChatId` to receive a failure notification when delivery to
the cron target fails.

```yaml
adminChatId: <admin-chat-id>
defaultDeliveryChatId: <default-chat-id>
defaultDeliveryThreadId: <positive-topic-id>
```

Agent `workspaceCwd` values are resolved relative to the control workspace
unless they are absolute paths. Pi extension artifacts are loaded from the
package build under `dist/extensions/pi`.

Satellite agent workspaces may symlink `.claude/rules/platform` to the
configured `agents.main.workspaceCwd` `.claude/rules/platform`. Pi context
assembly includes that exact contained realpath match and keeps bundle headings
under the satellite `.claude/rules/platform/<file>.md` path. Other
out-of-workspace rule directories, custom rules, imports, output styles, and
escaping rule-file symlinks remain skipped.

Opt-in [same-host Pi collaboration](docs/collaboration.md) connects configured
agents, exact bot sessions, logical threads, and standalone Pi terminals through
a user-only socket owned by the running bot. Sends/replies return receipts without
waiting for the peer; internal turns use separate output handling and never enter
the normal human relays. See the guide for the configuration, package extension,
address types, continuing conversations, receipt semantics, and trade-offs.

The optional [private-topic presentation policy](docs/collaboration.md#private-topic-presentation)
uses that same extension and the ordinary human turn to select a concise semantic
name and a separate thematic catalog icon for one automatic initialization, plus
explicit manual edits. It opts in all authorized private DM topics using the
actual bot identity; it adds no commands or extra model calls.

Optional top-level `piExtraExtensions` entries allow operator-approved external
Pi extension entrypoints in normal bot-created interactive RPC sessions:

```yaml
piExtraExtensions:
  - /opt/minime/pi-extensions/approved-extension.ts
```

Entries are validated as non-empty absolute path strings during config load.
The bot still starts Pi with `--no-extensions`, loads its first-party wrappers
explicitly, then appends each approved extra unchanged as a repeatable
`--extension` argument. Each configured file must exist on the host that starts
Pi; a missing file fails the interactive spawn with a clear error.
`PI_EXTENSIONS_DISABLED=1` disables both first-party wrappers and configured
extras for a spawn. Cron extension subsets keep their existing first-party-only
scope. Subagent and ask-agent child spawns load the non-recursive first-party
wrappers, including the Codex transport overflow normalizer; ask-agent target
children also load approved `piExtraExtensions`, but reject configured extras
that point back at the first-party `subagent` or `ask-agent` wrappers.

Bot-created RPC sessions do not provide an interactive extension UI bridge.
Blocking `select`, `confirm`, `input`, and `editor` requests are answered as
cancelled; fire-and-forget UI updates are ignored. External extensions must
handle cancellation or provide a noninteractive path. Pi 1.10.0 does not bind
its RPC input reader until startup handlers complete, so a blocking dialog from
`session_start` instead fails session creation promptly and the child is reaped.

Agents opt into first-party `ask_agent` handoffs with an `askAgent` block. Both
the caller and target must have `enabled: true`; an omitted `canAsk` on an
enabled caller means wildcard allow, and `deny` overrides allow rules. Use
neutral agent ids and workspace placeholders in shared examples:

```yaml
agents:
  main:
    workspaceCwd: ./agent-workspace
    model: gpt-5.5
    askAgent:
      enabled: true
      canAsk:
        - helper
  helper:
    workspaceCwd: ./helper-workspace
    model: gpt-5.5-mini
    askAgent:
      enabled: true
      deny:
        - "*"
```

The target runs as a one-shot full Pi child in its own `workspaceCwd` with its
assembled context. Ask-agent children do not load recursive `subagent` or
`ask_agent` tools in the MVP.

The Pi tool is named `ask_agent` and accepts `agent`, `question`, and optional
`context`. Questions and caller-provided context are capped at 64 KiB. Returned
answers are capped at 32,768 UTF-16 code units and 128 KiB with a
`…[truncated]` marker. Successful tool content is JSON
with `answer`, `truncated`, and `needsClarification`; tool details also include
the caller and target ids.
Structured errors use stable codes such as `caller_unknown`, `target_unknown`,
`context_failed`, `not_enabled`, `denied`, `invalid_request`, `config_unavailable`,
and `spawn_unavailable`.

A local caller can ask an isolated target when its controller route sets
`workerRuntime.inboundConsultation: true` and the worker descriptor enables
`inbound-consultation`. The existing `askAgent` rules still apply. Omit the
optional `context` field for these calls. Worker agents cannot initiate Ask
Agent calls. The worker runs a fresh, in-memory Pi invocation with a 120-second
deadline and uses the same Pi subscription login as the worker's chat and
scheduled jobs. See [isolated Ask Agent](docs/agent-runtime.md#inbound-ask-agent)
for the worker tool allowlist and error codes.

## Knowledge v2 Layout

Agent workspaces may use the package-owned Knowledge v2 layout:

- `wiki/schema.md` declares `format: minime-knowledge-v2` and the page contract.
- `wiki/index.md` is the catalog/discovery file maintained by package helpers.
- `wiki/pages/<type>/**/*.md` contains synthesized durable knowledge pages.
- `diary/**` contains narrative history and is excluded from default search.
- `raw/**` contains external, user-provided, or source inputs.
- `artifacts/**` contains process evidence such as plans, reports, runbooks,
  retained logs, and task outputs; it is outside the default knowledge corpus.

Route source material to `raw/**`, generated process evidence to `artifacts/**`,
and durable conclusions to `wiki/pages/**` with links back to source material.
The legacy `reference/` name is tolerated during compatibility, but
`artifacts/` is the target process-artifact namespace.

Knowledge pages are Markdown files under `wiki/pages/<type>/**/*.md`, where
`type` is `user`, `project`, `feedback`, or `reference`. Page frontmatter is
flat YAML with required `name`, `description`, and `type`; optional fields are
`confidence`, `revisit_if`, and `originSessionId`. The Markdown body passed to
`knowledge update` must not include its own frontmatter. `--op create` refuses
existing pages, `--op update` requires an existing page, and `--op upsert`
creates or updates as needed while regenerating `wiki/index.md`.

Archive and restore are reversible managed moves. Archiving
`wiki/pages/<type>/<path>.md` preserves its serialized bytes at
`artifacts/knowledge-archive/wiki/pages/<type>/<path>.md`, removes the active
page from `wiki/index.md` and default search, and returns both paths. Restoring
uses the same original `wiki/pages/**` path to move those bytes back into the
active corpus. The helper rejects missing sources, symlinks, path escapes, and
occupied or duplicate active/archive destinations instead of overwriting
either copy. When first-party Pi extensions are enabled, their integrity guard
also blocks direct write, edit, and mutating shell access to both
`wiki/pages/**` and `artifacts/knowledge-archive/**`; use `knowledge update`
for either side of the managed move. Explicitly destructive recursive,
archive-extraction, and worktree-mutating Git operations are also blocked when
they target an ancestor containing either managed tree. Read-only commands and
mutations confined to unrelated subdirectories remain available.

### Knowledge Git synchronization

`minime-bot knowledge sync` is a coordination mechanism for a trusted,
cooperative agent in a single-user workspace. The Pi protection and managed
command provide safe defaults and actionable errors; they are not an access
control boundary against another process running as the same user.

The command accepts only a Knowledge v2 agent workspace that is itself the Git
root, is on local `main`, has a clean worktree containing only committed input,
and has an `origin/main`. It fetches `origin/main`, prepares divergent merges in
a temporary detached worktree, validates the complete Knowledge corpus, and
fast-forwards canonical `main` only after validation. It then pushes and verifies
that local and remote `main` are equal. The command never loads control-workspace
secrets and does not force-push, reset, rebase, or select a silent winner.
Fetch and push explicitly disable recursive submodule behavior, so synchronization
does not contact or publish repositories referenced by submodules.
Git command output is bounded at 64 MiB; an overflow fails without echoing the
captured Knowledge content. Each Git invocation is also non-interactive and
bounded to two minutes; a timeout returns a typed command failure and releases
the shared Knowledge lock.

For automation, success exits `0`; rejected input exits `2`; and locked,
conflict, unavailable, unsupported, or internal failures exit `1`. With
`--json`, success and failure responses are written to stdout. Success includes
`classification`, `commit`, and `attempts`; failure includes `status`, `reason`,
and optional `conflictPaths` or `attempts`. Without `--json`, success is written
to stdout and failures are written to stderr.

Preflight also rejects unfinished merge/rebase/cherry-pick state, ignored or
otherwise uncommitted managed Knowledge files, and tracked copies of the runtime
lock or reclaim marker. Sync shares `.tmp/knowledge-update.lock` with
`knowledge update`; concurrent update/sync calls return a typed locked response,
and an expired lock is reclaimed only when its recorded process is no longer the
same live process.

Sync evaluates the real commit graph with replacement refs and legacy graft
overlays disabled. Repository hooks are disabled for transaction-owned fetch,
recovery-ref, worktree, merge, commit, fast-forward, and push mutations so hooks
cannot alter the canonical transaction. Divergent merge commits also disable
commit signing and use the fixed `minime-bot` name with the
`minime-bot@users.noreply.github.com` email address.

For paths changed on both sides, sync accepts only Git's standard text or binary
merge behavior. It rejects `union` and custom merge drivers, configured
overrides of the built-in `text` and `binary` driver names, and other settings
that can hide conflicts. Sync also rejects Git check-in transformations on any
managed Knowledge file, including clean filters, `ident`,
`working-tree-encoding`, and `text`/`eol` attributes, because they can alter
committed variants. Effective `core.autocrlf` values other than `false` or unset
are rejected for the same reason. Tracked files carrying `skip-worktree` or
`assume-unchanged` index flags are also rejected because those flags can hide
uncommitted work from Git's cleanliness check. Structural log history and active
pages must be valid UTF-8; active pages also cannot contain NUL bytes. Remove the
transformation, invalid bytes, or index flag before retrying.

Before any history-changing convergence, both observed tips are retained under
synthetic refs such as
`refs/minime/knowledge-sync/recovery/local-<commit>` and
`refs/minime/knowledge-sync/recovery/remote-<commit>`. Sync temporary worktrees
are removed only after local and remote `main` are verified equal. Recovery refs
are removed only after both observed tips are reachable from that canonical
commit; a failed or interrupted convergence retains recovery state for an
idempotent retry.

A nonzero result after candidate validation can mean canonical local `main` has
already advanced, or that local and remote `main` converged but cleanup did not
finish. Do not reset either branch. Rerun `knowledge sync`; retained recovery
state makes that retry idempotent.

Git handles ordinary three-way merges first. A conflicting managed page becomes
one schema-valid unresolved page containing both complete committed variants,
their source commit IDs, an explicit unresolved body marker, and `revisit_if`
review guidance. Non-UTF-8 variants are retained as explicitly marked base64
bytes. Divergent merges regenerate `wiki/index.md` from every active page in
locale-independent UTF-8 byte order and form a deterministic union of both
structural logs. No-op and linear histories
instead require the committed index to already equal the complete generated
corpus; ahead/behind histories must also preserve append-only ancestor log
history. Conflicts outside managed Knowledge, or unsupported schema, issues, and
archive conflicts, stop without changing canonical `main`.

Use `knowledge update` to create, edit, archive, or restore managed pages, commit
those changes normally, and use `knowledge sync` to reconcile committed history.
When the first-party Pi extension is enabled, direct managed writes and raw Git
worktree commands such as `merge`, `pull`, `rebase`, `cherry-pick`, `checkout`,
`switch`, and destructive `reset`, `restore`, or `clean` remain blocked.

Every committed modifying operation appends a structural entry to
`wiki/log.md`: `create`, `update`, `archive`, or `restore`. An upsert records
the create/update action it actually performed. Entries retain the original
page path; archive and restore entries also identify the mechanical archive
path. Failed or rolled-back operations do not append log entries, and the log
does not contain page bodies.

`knowledge maintain` implements a fixed policy intended for a parent-owned
weekly schedule:

- It measures the raw `wiki/index.md` size first. At or below 40 KiB (40960
  bytes), it does no candidate scan or mutation and emits no stdout by default.
- Above 40 KiB, it considers only project pages named for completed process
  records: `release-YYYY-M-PATCH.md` (the package CalVer page convention) or
  `issue-N.md` / `issue-N-<safe-slug>.md`. Release records are treated as
  completed; issue records require `N` in the caller-supplied positive-integer
  JSON array passed with `--closed-issues`. The package does not fetch issue
  state. Record age comes from `mtime`, not from interpreting a filename suffix
  as a calendar completion date.
- A candidate must have been unmodified for at least 30 days. Filesystem
  `mtime` is the conservative age clock, so any recent edit restarts the wait.
  A page containing the optional `revisit_if` frontmatter field is treated as
  mixed/current and skipped.
- Eligible pages are archived oldest first, with path as the deterministic
  tie-breaker, until the regenerated index is at or below 30 KiB (30720 bytes)
  or eligible pages are exhausted. The watermarks and age cannot be overridden.

Use `--json` to print the bounded maintenance manifest. `--report` writes the
same fixed-schema evidence to a contained workspace JSON path outside
`wiki/**` and `artifacts/knowledge-archive/**`; requesting a report also makes
an otherwise quiet run print its summary. The manifest reports before/after
bytes, archived and skipped counts, bounded paths/errors, stop reason, and
whether mutation occurred.

Closed-issue evidence accepts at most 1,000 array entries. A manifest retains
at most 100 archived paths and 20 errors (each error message is at most 240
characters); `archivedPathsOmitted` and `errorsOmitted` report additional
entries. `stopReason` is one of `below-high-watermark`,
`low-watermark-reached`, `eligible-exhausted`, or `unsafe-failure`. An
`unsafe-failure` manifest is still emitted or reported as requested, but the
CLI exits with status 1 so scheduled callers can alert on incomplete scans or
unverified state changes.

A one-time cleanup is deliberately separate from periodic maintenance:
operators review completed dated pages and invoke explicit installed
`knowledge update --op archive` operations for the selected original paths.
There is no force flag that weakens the fixed 40 KiB/30 KiB/30-day maintenance
policy. Production selection, scheduling, and private cron configuration stay
outside this public package.

## Running

Build first, then run the compiled runtime with an explicit control workspace:

```bash
npm run build
MINIME_CONTROL_WORKSPACE_ROOT=/path/to/workspace node dist/main.js
```

The launchd example uses separate `PACKAGE_ROOT` and `CONTROL_WORKSPACE`
placeholders and sets `MINIME_CONTROL_WORKSPACE_ROOT` in the service
environment.

### Runtime Session Controls

Send `/effort` in Telegram to see the effective reasoning level, where it comes
from, and the levels the current model supports. Send `/effort high` to pin the
current conversation or `/effort inherit` to remove its pin. To change the
routed agent's default for its current provider and model, send
`/effort default high` in a private chat with a DM binding, as with `/fast`.
Conversations that inherit, including local Discord lanes, pick up the new
default on their next message.
Until the agent has a saved default for that model, it uses the configured
thinking level or Pi's settings.

You can also ask in plain language to show or change effort through the
`set_session_effort` tool. A conversation override applies from the next model
request, including within a running tool loop. Overrides survive reconnect, idle
closure, and bot restart. Cleaning or rebinding a conversation removes its
override. Effort controls are available in local Telegram Pi sessions and use
plain-text replies.

`/clean` clears queued work, deletes the stored session state for that chat, and
supersedes any in-flight startup for the same chat. The next accepted message for
that chat starts a fresh Pi session instead of resuming the previous one.

If Pi reports `No session found matching ...` while resuming a stored session id,
the bot discards that stale resume once and starts a fresh Pi session. These
graceful stale-resume recoveries increment
`bot_pi_session_resume_discarded_total`; recovered stale resumes and
`/clean`-superseded startups do not increment `bot_session_crashes_total`.

Message buffers remain capped at 20 inputs. Over-cap input is not processed and
receives a coalesced resend-later notice, at most once per chat every 30 seconds.
`bot_message_queue_saturation_total` counts rejected inputs with a bounded
`buffer` label (`debounce` or `collect`), while
`bot_message_queue_rejection_notices_total` records `sent`, `failed`, and
`rate_limited` notice outcomes without identifying the chat.

Ordinary Telegram inputs received during an active Pi turn remain bot-owned
queue entries until a first-party Pi lifecycle gate atomically accepts and
enqueues the exact correlated correction. The queue offers entries serially in
arrival order: matching enqueue acceptance opens the next offer so Pi's
configured steering mode can group already-waiting corrections, but ownership
does not transfer yet. Only the matching consumption result transfers that
exact entry to Pi and removes it from fallback collection. Rejection, write or
child failure, or turn settlement before consumption leaves it for the existing
ordered follow-up drain. This keeps the process-lifetime
no-known-loss/no-duplicate boundary without an independent acknowledgement
timeout or retry loop. When first-party Pi extensions are deliberately
disabled, the queue uses fallback instead of attempting acknowledged steering.
Acknowledged media keeps session-lifetime file ownership, while fallback and
dropped entries retain their existing cleanup behavior.

The acknowledged path applies to text (including source, reply, and forward
framing), voice transcripts, photos, documents, supported media, and reaction
context. Both `/reconnect` and `/clean` explicitly clear pending and mid-turn
queue entries, including an acknowledgement currently in flight, and late
results cannot restore those dropped entries. `/reconnect` preserves stored
conversation state; `/clean` deletes it.

Native Pi steering takes effect after the current complete tool-call batch and
before the next model call; it does not interrupt a running tool or its sibling
calls. The child lifecycle gate remains available through retry backoff,
compaction, and queued continuations until `agent_settled`. Pi's configured
steering mode remains authoritative. Telegram's idle 3-second debounce, queue
cap and saturation policy, permanent final delivery, and outbox behavior are
unchanged.

In Telegram DMs, native draft streaming pauses for the current relay as soon as
another authenticated message enters the same chat topic. This cosmetic pause
does not change steering or final delivery: consumed steering continues in the
current Pi turn without reactivating the draft, including across queued-response
resets. If steering is rejected or remains unconsumed, the ordered fallback runs
after the current relay settles; that independent relay may stream a fresh
draft. Passive echo and shutdown steering remain best-effort, and Discord
message-queue behavior is unchanged.

Media downloads retry transient network or stream failures and HTTP 408, 429,
and 5xx responses up to three attempts, honoring a bounded `Retry-After` value.
`bot_media_download_retries_total` records bounded `recovered` and `exhausted`
outcomes. Permanent HTTP, size-limit, conversion, transcription, and empty
transcript failures are not retried; user replies identify the failed stage
without exposing transport details.

For locally transcribed Telegram and Discord voice, the canonical `config.yaml`
may set `whisperModel` to an absolute model path (a leading `~/` expands to the
user home directory). When absent, it defaults to
`~/.minime/models/ggml-large-v3-turbo.bin`. Instance overlays cannot override
this setting, and `WHISPER_MODEL` no longer selects the model. A missing,
unreadable, or unusable model file degrades only voice transcription: startup,
deployment, and non-voice behavior continue, while the affected voice request
receives the existing bounded failure reply. Workspace validation reports the
effective path as a non-fatal warning and does not download or replace models.

The optional
`WHISPER_GLOSSARY_PATH` selects a UTF-8 plain-text glossary with one trimmed
term per line; blank lines and lines whose first non-whitespace character is
`#` are ignored. The first spelling and order win under NFKC,
case-insensitive deduplication, and only the largest whole-term prefix fitting
the 220-byte prompt budget is used. The file is reread for every transcription
so edits apply without a restart. An unset or missing path, or a file with no
usable bounded terms, leaves the Whisper invocation unprompted.

Streaming draft backpressure is reported by
`bot_draft_scheduler_events_total`; its bounded `event` label is one of
`throttled`, `coalesced`, `rate_limited`, or `failed`. These cosmetic outcomes
are kept separate from user-visible final response failures, which increment
`bot_final_delivery_failures_total`; neither metric uses chat identifiers or
message content as labels.

Pi interactive sessions normalize Codex/OpenAI request-byte transport overflows
before Pi decides retry versus compaction. When diagnostics include a WebSocket
1009/message-too-big signal with a pre-stream or `requestBytes` marker, the bot
treats the failure as context overflow so Pi can compact and retry. A generic
`Codex SSE response headers timed out` message alone is not treated as overflow.
If recovery fails, the delivered error includes the original 1009/message-too-big
cause. `PI_EXTENSIONS_DISABLED=1` disables this normalizer with the other
first-party wrappers.

Telegram polling liveness is based on successful `getUpdates` completions,
including empty responses during quiet chats. The runtime uses a 30-second
long-poll timeout and treats 90 seconds without successful poll progress as
stale. A bounded API check then distinguishes a reachable stalled poller from
degraded connectivity. A reachable API with no poll progress triggers one
deliberate `poll_stalled` restart. After degraded connectivity, polling uses
grammY's short retry cadence and gets one stale-threshold recovery window before
that restart can be selected. A failed or timed-out reachability check records
`api_unreachable` while keeping the process, queued messages, and active turns
alive; ordinary Telegram silence never causes a restart. Delayed Telegram
commands, messages, media, and reactions continue through normal handling
regardless of `sessionDefaults.maxMessageAgeMs`; that setting remains the
Discord stale-message cutoff. The low-cardinality metrics are
`bot_telegram_poll_progress_age_seconds`, `bot_telegram_poll_in_flight`,
`bot_poll_watchdog_checks_total`, and `bot_poll_watchdog_restarts_total`.
Because grammY pauses simple polling while middleware runs, bounded media
preprocessing is tracked separately and allowed up to ten minutes before it is
treated as a stalled handler.

Polling failure recovery depends on the active conversational platforms. A
Telegram-only deployment with Telegram agent bindings exits for supervisor
restart. When Discord has live agent bindings, the process keeps Discord online,
waits for grammY's final Telegram polling cleanup to settle, and retries Telegram
after exponential delays from five seconds up to one minute; all `getUpdates`
calls, including the signal-less final update-offset confirmation, are bounded
at 45 seconds. A successful polling-loop request resets that delay. A started
transport counts only when it has conversational bindings.

### Reload Telegram group bindings

On a release that documents Telegram group binding reload, first confirm that
the running Telegram poller is using that release and verify its PID. Save the
group binding edits, including any instance identity overrides, then send
`kill -HUP <verified-bot-pid>` to that process. Older releases can terminate on
this signal. Check the bot log for the reload result.

Reload reads the same base config, local overlay, and instance overlay as
startup and verifies the running transport's Telegram credential. A rejected
reload preserves the previous routes. Use
`minime-bot config validate` with the same workspace and instance environment
to check the config schema. Retry once any in-flight update and accepted work
on a group being removed have finished.

Reload supports adding and removing group bindings for agents configured at
startup. Use a restart for edits to existing bindings, including reassignment
of a chat or topic, and for changes to DM bindings, worker routes, the global
mention policy, or the running trigger input's target. Group chat/topic routes
must be unique. Removing the last Telegram binding requires another running
transport with conversational bindings.

## Launchd Operations

The packaged restart script is self-safe by default when the bot runs under
launchd:

```bash
scripts/restart-bot.sh --plist
```

That command validates the bot plist and current config, writes a fixed
one-shot restart supervisor plist labeled
`ai.minime.telegram-bot.restart-supervisor`, bootouts any stale supervisor
registration, lint-checks the generated plist, bootstraps the supervisor, and
returns before `ai.minime.telegram-bot` is stopped. The supervisor then runs the
worker restart outside the original bot/Pi process, records status and logs
under `~/Library/Logs/minime-bot/restart` by default, and performs the
launchd `bootout`/`bootstrap` sequence. If that fixed supervisor label is
already running, the request refuses to replace it instead of interrupting an
in-progress restart.

This `--plist` flow is a current-release self-restart: it does not change the
active release slot. A replacement is successful only when launchd's PID
matches the PID in the application-owned readiness marker after Telegram
`onStart` or successful Discord startup, and the match remains stable for the
bounded readiness window. A running PID alone is not serving readiness. If the
first bootstrap or readiness check fails, the worker cleanly unregisters that
failed startup and makes exactly one same-release recovery attempt from the
same validated plist. That retry is not version rollback; a second failure is
reported as a terminal restart failure.

Explicit foreground mode is for operator debugging only:

```bash
scripts/restart-bot.sh --worker --plist
scripts/restart-bot.sh --foreground --plist
```

Foreground/worker mode is guarded inside Pi child sessions. If
`MINIME_BOT_PI_SESSION=1`, it refuses to run unless
`MINIME_RESTART_UNSAFE_FOREGROUND=1` is also set. The normal in-bot path should
use `--plist` without `--worker` so the request can return before launchd tears
down the bot service. The implementation intentionally uses the fixed helper
label for stale-registration cleanup instead of custom lock files.

The bot and cron launch wrappers prefer the stable official Node runtime at
`$HOME/.minime/runtime/node`, with their existing PATH behavior as a fallback.
See [Official Node launch runtime](docs/launchd-operations.md#official-node-launch-runtime)
for the checksum- and signature-verified install, upgrade, process verification,
rollback, and manual TCC consent procedure.

Cron schedule deployment is separate from bot restart. Cron prompt and timeout
changes are read by the cron runner from the merged workspace cron files at
each execution, so they do not require restarting `ai.minime.telegram-bot`.
Each LLM cron inherits the model configured for its selected agent; there is no
per-cron model override or implicit package-level cron model pin.
Schedule changes that affect launchd plists are synced with:

```bash
minime-bot launchd crons sync --workspace /path/to/control-workspace --dry-run
minime-bot launchd crons sync --workspace /path/to/control-workspace
minime-bot launchd crons sync --workspace /path/to/control-workspace --no-prune
minime-bot launchd crons sync --workspace /path/to/control-workspace --launch-agents-dir /tmp/LaunchAgents
```

Ordinary installations should omit `--run-cron-script`; cron plists then use
the package's `scripts/run-cron.sh`. A deployment that atomically switches
between release slots may preserve its stable selector path during cron-only
sync, including dry-run, with an explicit override:

```bash
minime-bot launchd crons sync --workspace /path/to/control-workspace \
  --run-cron-script /path/to/deployment/current/scripts/run-cron.sh
```

The override is deliberately narrow. It must be a normalized absolute path to
an existing regular file named `run-cron.sh`, with owner read and execute bits.
A direct path's containing directory and file must be current-user owned and
not group/world writable. At most one current-user-owned directory symlink is
allowed; its target must stay below its parent trust directory, and that trust
directory, the resolved directories, and the file must meet the same ownership
and mode rules. Ancestors of the containing or trust directory must be owned by
root or the current user and must not be group/world writable; writable sticky
ancestors are allowed when their path entry is root/current-user owned. Invalid
overrides fail before plist writes or launchd commands.
The validated lexical path is retained in the plist so an atomic `current`
selector can switch slots without rewriting cron plists.

Programmatic callers of `generateLaunchdCronPlists()`,
`writeLaunchdCronPlists()`, `planLaunchdCronSync()`, and `syncLaunchdCrons()`
may pass the same path as `runCronScript`. Explicit API values use the same
validation and lexical-path behavior as the CLI option and fail before cron
loading or side effects.

The sync command owns only the `ai.minime.cron.*` namespace. By default it
creates or updates active cron plists, lint-checks changed plists, re-bootstraps
changed active cron labels, and prunes stale or disabled owned cron plists by
booting them out, retiring that cron's exact terminal `.exit.prom` and
`.success.prom` snapshots after proving it inactive, and deleting the plist
without bootstrapping it again. Dry-run reports the planned retirement without
deleting metrics. `--no-prune` leaves stale owned cron plists and terminal
metrics in place for emergency/manual operation. `--launch-agents-dir`
overrides the default `~/Library/LaunchAgents` target. Cron sync must not
bootout, bootstrap, signal, or otherwise restart `ai.minime.telegram-bot`.

Planning uses byte identity as a fast path. If an existing plist has different
bytes, the configured `plutil` converts the existing file and desired in-memory
content to JSON for a deep value comparison, then checks the existing plist's
read-only XML conversion so integer/real type drift is not erased by JSON.
Formatting and dictionary key order do not cause updates; array order and
scalar, runner, or schedule changes do. Parsing is fail-closed: startup, exit,
or malformed conversion output plans `update` without exposing parser output,
plist contents, or paths.

Dry-run may perform that read-only parser comparison, with desired content sent
on standard input, but creates no temporary files or directories and performs
no writes, plist lint, launchctl calls, or other state mutation.

Each completed new logical cron run updates atomic node-exporter textfile
snapshots with a bounded `cron` label. The terminal snapshot contains exit
state, both counters, and the last-run timestamp; the separate success
timestamp snapshot changes only after success:

- `minime_cron_last_exit_code{cron}` is the latest terminal exit state;
- `minime_cron_last_success_timestamp{cron}` changes only after success;
- `minime_cron_runs_total{cron,outcome="success|failure"}` counts exactly one
  closed outcome per logical invocation and survives normal runner restarts;
- `minime_cron_last_run_timestamp_seconds{cron}` records the latest terminal
  classification time.

The runner writes these snapshots to
`/opt/homebrew/var/node_exporter/textfile` by default.
`CRON_HEALTH_TEXTFILE_DIR` overrides that location; it must be writable by the
runner and match the directory collected by node-exporter. Canonical cron sync
persists an explicit selection in generated plists and uses that persisted
directory when retiring a stale or disabled cron's exact snapshots.

Terminal metric persistence is fail-closed: a directory, lock, state-read, or
snapshot-write failure is reported on standard error and leaves the runner
non-zero instead of silently completing against an older snapshot.

LLM crons receive a package-owned instruction allowing the exact standalone
final non-empty line `[[MINIME_CRON_UNRESOLVED_V1]]`. The runner strips that
line from delivery, delivers any clean report through the ordinary
retry/outbox path, and then records a non-zero logical failure. Embedded,
quoted, repeated, or non-final marker-like text is ordinary output, and script
cron output is never interpreted as this marker.

The cron runner also appends versioned JSONL evidence to
`$LOG_DIR/cron-diagnostics.jsonl`. The package keeps this file owner-only at
mode `0600`. Events contain only allowlisted metadata and bounded,
control-character-sanitized, secret/URI-redacted final output or controlled
failure summaries; they never contain prompts, commands, environment/config
objects, raw child diagnostics, or stacks. A `runId` correlates one invocation, while replay
delivery events also carry `originalRunId` to correlate them to the run that
created the pending output. Rotation is deployment-owned: deployments must
rotate this exact file with copytruncate-compatible behavior because cron
processes may append concurrently. The package does not rotate it.

Execution failures no longer send a direct generic `Cron FAIL` message or
create a failure-notice outbox entry. Prometheus and Alertmanager own terminal
incident grouping, repeats, and recovery. The diagnostic JSONL retains safe
structured execution evidence, and bounded legacy diagnostics remain in the
per-cron local log. The existing admin fallback for a delivery-path failure is
unchanged. On upgrade, an old queued `failure-notice` record is discarded
without delivery.

Cron delivery is pickup-first. At the start of each scheduled invocation, the
runner tries to deliver any result owed by that cron before generating new
output. After bounded in-process delivery retries fail, it stores the exact
generated output in one atomic, durable outbox slot per cron. A queueable
pickup failure stops the invocation before generation, so a newer result
cannot overwrite the pending one. Transient failures retain output indefinitely,
with one pickup attempt per scheduled invocation and no missed-run replay.
For time-sensitive reminders, set optional `deliveryMaxAgeMs` to a positive
integer in milliseconds (for example, `deliveryMaxAgeMs: 3600000` for one hour).
At pickup, the current cron setting discards output whose age since creation
has reached that limit before generating a new result. Leave it absent for
valuable reports that must survive prolonged outages.

Proven Telegram API 4xx rejections except 429 (such as a deleted topic or blocked
bot), and local destination validation errors, take the terminal clear/admin
notice path so corrected configuration can run. Rate limits, 5xx, network errors,
and unknown responses remain queueable. Legacy failure notices are dropped.
Queue, redelivery, expiry, deferral, and terminal decisions are recorded as
structured attempts/dispositions in `cron-diagnostics.jsonl` and as existing
`OUTBOX` lines in `cron-<name>.log`.

Pickup-only outbox preflight failures and deferred redelivery attempts do not
start a new logical cron run, so they do not change terminal metrics or
counters. Their JSONL replay evidence, non-zero process exit, and existing
`OUTBOX` log lines support diagnosis.

Delivery has at-least-once, not exactly-once, semantics: a process crash after
the chat accepts a message but before the outbox record is cleared can produce
a duplicate, including for multi-chunk messages. Ordinary bot API calls also
allow two short, abort-aware transport retries shared across their bounded
429/5xx retry loop; an ambiguous transport failure can duplicate a write.
Typing and drafts skip retries, and polling uses its own retry loop.
Recovery occurs only on the same cron's next scheduled invocation; there is no background sweeper or
receipt-based deduplication. Pending records for crons that are disabled or
removed remain inert, inspectable files until an operator handles them.

See [Cron delivery outbox](docs/launchd-operations.md#cron-delivery-outbox) for
the record location and safe handling guidance.

### Host-native monitoring

The package also ships a Python-standard-library Telegram sender, loopback
Alertmanager webhook, and one-shot runtime doctor. They do not load Node or
package JavaScript, and the doctor can report failures of the container
monitoring stack itself. See [Host-native monitoring and Telegram alerts](docs/monitoring.md)
for prerequisites, configuration, installation, validation, diagnostics, and
rollback.

The webhook can optionally verify current Alertmanager groups and forward a
bounded human-readable summary to the ordinary bot trigger input. In bridge
mode, delivery failures stay quiet on Telegram and return a retryable response
to Alertmanager; no raw payload, native duplicate, or direct fallback is sent.
Runtime doctor uses the same input when configured and bounds its optional
sanitized control-path notice in the doctor's existing transition document.
With trigger settings absent, both host-native sources retain their existing
direct Telegram compatibility behavior.

## Repository Boundaries

Do not add private workspace files to the package root. In particular, this
repository should not contain root `config.yaml`, `crons.yaml`, `CLAUDE.md`,
`.claude`, `USER.md`, `IDENTITY.md`, `MEMORY.md`, `reference/`, `memory/`, or
`artifacts/`.

The fixture under `test-fixtures/minimal-workspace` is intentionally minimal and
contains only public-safe sample paths and placeholder IDs.

## Validation

Run these commands from the package root before opening a pull request:

```bash
npm ci
npm test
npm run build
npm pack --dry-run
npm run check:schema-guard-contract
node dist/cli.js --help
npm run workspace:validate -- --workspace test-fixtures/minimal-workspace

git ls-files | grep -E "^(node_modules/|dist/|\.tmp/|\.claude/|config\.yaml|config\.local\.yaml|crons\.yaml|crons\.local\.yaml|CLAUDE\.md|USER\.md|IDENTITY\.md|MEMORY\.md|reference/|memory/|artifacts/)" && exit 1 || true
npm run check:schema-guard-contract
```

For a focused test run, pass one or more test paths after `--`, for example:

```bash
npm run test:file -- src/__tests__/pi-compaction-retry.test.ts
```

`test:file` forwards those paths to Node's test runner and uses the same
per-test timeout and process-group watchdog as `npm test`.
`npm test` gives each Node test 240 seconds and bounds the complete suite at
30 minutes; CI adds a 35-minute outer job limit. On a suite timeout, the
watchdog reports the stage, command, elapsed time, and live process-group
evidence, exits with status 124, and cleans the group with bounded `SIGTERM`
then `SIGKILL`. For focused runs, set `MINIME_TEST_SUITE_TIMEOUT_MS` or
`MINIME_TEST_TERMINATION_GRACE_MS` to a positive millisecond value no greater
than 2,147,483,647, and use `MINIME_TEST_STAGE` to label diagnostics.

Changes should land through pull requests. Do not push directly to `main`.
