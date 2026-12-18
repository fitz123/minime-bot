# Changelog

## 2026.12.1

- Upgrade packaged Pi to 1.10.0 for the current Codex catalog, including GPT-6.3 Astra, while preserving session continuity and single-request consultations and quiet intake (#300, #301).

## 2026.12.0

- Quiet Telegram intake can use two new, unmentioned itinerary documents on one addressed request without archiving originals (#295, #298).

## 2026.11.18

- Add opt-in quiet Telegram text intake and managed private project synthesis (#295, #296).

## Unreleased

## 2026.11.17

- Preserve exact subscription model IDs in worker consultations without accepting fuzzy matches (#293).

## 2026.11.16

- Support opt-in, one-shot Ask Agent consultations on isolated workers (#289).

## 2026.11.15

- Add per-topic reasoning effort and personal-agent model defaults (#240, #241).

## 2026.11.14

- Support explicit conversation adoption and rollback for worker lanes, and opt-in scheduled LLM execution with controller-owned delivery (#285).

## 2026.11.13

- Keep prices, emphasized labels, inline charts and genuine formulas distinct in Telegram replies (#245, #284).

## 2026.11.12

- Reload Telegram group binding additions and removals explicitly without restarting the running poller. Rejected changes keep the previously applied routes (#280, #282).

## 2026.11.11

- Support opt-in worker routing for new text conversations; local routing stays the default (#279).
- Clarify outbox delivery for suppressed responses (#278).

## 2026.11.9

- Add opt-in immutable shared behavioral resources across managed Pi entrypoints, keeping private context separate (#252, #253).
- Prepare isolated execution workers with durable session bindings, bounded lifecycle handling and explicitly selected local/Knowledge capabilities; existing routing stays unchanged by default.
- Preserve current cron, private-topic, collaboration and quota behavior; strengthen fixture isolation (#271, #273).

## 2026.11.7

- Report reasoning-only length outcomes without falsely assuming compaction occurred (#197, #264).
- Preserve existing settlement, continuation, EOF and partial-visible behavior; broader incomplete-response handling remains open.

## 2026.11.6

- Deliver explicitly marked detached agent results through the same native Telegram rich renderer as chat (#261, #262).
- Preserve ordinary service messages, confirmed-result echoes, and fail-closed no-replay handling for uncertain or partial sends.

## 2026.11.5

- Keep scheduled LLM and script jobs in normal mode independently of interactive Fast preferences (#258, #259).
- Preserve cron Fast-off scope through cooperative Pi and Codex descendants without changing chat settings, models or reasoning; include executable CLI enforcement and offline packaged-request verification.

## 2026.11.4

- Read Codex subscription quota with a bounded OAuth usage GET rather than an inference probe (#61, #256).
- Display actual server-reported limit families, durations and resets; refresh `/status` on demand and clearly age cached data after refresh failures.
- Export dynamic quota metrics without relabeling weekly usage as five-hour usage, preserve legacy cache readability and keep collector textfiles readable.

## 2026.11.3

- Allow standalone read-only Knowledge CLI get/search commands through the Knowledge integrity guard (#254).
- Preserve managed-file mutation and output-redirection protection; compound or unsupported shell syntax retains conservative fallback.

## 2026.11.2

- Simplify `/fast` output and move technical priority/scope details to read-only `/fast help` (#219, #250).
- Show Fast preference beside the actual current thread model/thinking in `/status`, distinguishing inheritance, overrides, unavailable models and read errors without changing settings or quotas.

## 2026.11.1

- Upgrade the coherent package-owned Pi runtime to 1.5.0, with offline RPC, session resume, extension and tool compatibility checks (#219).
- Add explicit agent/exact-model Codex Fast opt-in, initially off, with persistent per-thread `/fast` overrides and agent defaults for identified non-chat consumers. Telegram default writes require a private DM binding. Preserve reasoning, independent provider tiers and `models.json`; ship an offline installed-package verifier and upstream MIT attribution.

## 2026.11.0

- Preserve explicit heading hierarchy, separated paragraphs and schedule line breaks in simple native Telegram drafts and final answers (#245, #246).
- Keep short replies unpadded and complex Markdown on its existing paths; cover Unicode, block budgets, media custody and conservative syntax routing.

## 2026.10.5

- Retain bounded, redacted, run-correlated diagnostics for LLM and script crons, including logical failures, safe timeout/error metadata, delivery attempts, replay/queue dispositions and terminal outcomes (#242, #243).
- Keep diagnostics fail-soft and owner-only, document deployment-owned rotation, and preserve existing execution, delivery, outbox, metric and exit behavior.

## 2026.10.4

- Improve fresh-Markdown Knowledge retrieval with ranked partial whole-word matches and exact identity priority (#237, #238).
- Accept bounded caller-provided query variants in native tools and CLI; share corpus reads, merge results with coverage-weighted fusion, and isolate catalog entries.
- Preserve source/get contracts, document lexical and score limitations, and add same-call reformulation guidance without an index, cache, embedding service, or extra LLM call.

## 2026.10.3

- Use correlated native Pi prompt dispositions instead of post-prompt completion probes (#233, #235).
- Complete handled prompts without a lifecycle while preserving independently observed work, partial/batched frames, acknowledged-steer consumption, and identity/liveness probes.
- Leave compaction behavior and the pinned Pi version unchanged.

## 2026.10.2

- Send fresh and retained Telegram cron results through native Rich Messages using the existing renderer and adapter (#218, #231).
- Preserve result suppression, sender/topic routing, bounded delivery retries and deterministic failure recovery; retain ordinary service notices and 15-second interactive drafts.
- Add cron-path transport/retention regressions and document the substantive delivery-path audit.

## 2026.10.1

- Deliver Telegram agent answers as native rich messages with headings, formatted paragraphs and interleaved JPEG/PNG outbox photos (#218, #229). Keep commands, errors, service notices and Discord on their existing paths.
- Reuse text-only rich drafts with the 15-second refresh and existing scheduler; preserve literal content and bound native payloads without ordinary-text fallback.
- Retain unconfirmed inline-photo reservations through cleanup and internal turns; receive bounded rich and immediate-reply photos as actual Pi vision input.

## 2026.10.0

- Add opt-in same-host Pi collaboration through a bot-hosted private Unix socket: discover and address configured agents, logical threads, exact sessions and standalone terminals with nonblocking continuing send/reply conversations (#222, #227).
- Keep internal turns under SessionManager ownership with human-input priority and isolated drafts/text/outbox; preserve exact-context resume and existing ask_agent behavior.
- Document ephemeral receipt uncertainty, reconnect without replay, bounded conversations and ordinary PTY/Agterm participation.

## 2026.9.4

- Refresh stable Telegram drafts every 15 seconds during quiet tool gaps, before
  the shortest known client expiry (20 seconds on iOS), instead of every 25 seconds
  (#149, #225). Preserve suspension, rate-limit handling and draft identity.

## 2026.9.3

- Bound Telegram transport retries and make typing single-flight, abortable and
  nonblocking without changing polling or restart behavior (#223).
- Preserve useful generated cron output across prolonged outages, classify
  permanent delivery errors, and support `deliveryMaxAgeMs` for stale reminders.

## 2026.9.2

- Update all four package-owned Pi packages to 0.99.1 and grammY to 1.46.0;
  support bundled Pi entrypoints and nullable auth-header types while preserving
  provider/model settings, session history and existing extension behavior (#219).
- Refresh the remaining compatible stable dependencies. Keep TypeScript at 6.0.3
  because extension artifact generation requires compiler APIs absent from 7.0.2.

## 2026.9.1

- Gate supervised bot restarts on application-owned per-process readiness and
  bounded stability, with verified incumbent recovery when startup fails (#215).

## 2026.9.0

- Probe Pi through its correlated RPC control plane before enforcing the fixed
  30-minute response-silence boundary, preserving verified-live turns (#208).

## 2026.8.9

- Make the canonical shared config own the local Whisper model path, default to
  `large-v3-turbo`, keep missing models non-fatal outside the affected voice
  request, and surface bounded runtime diagnostics plus a non-fatal workspace
  validation warning (#146).

## 2026.8.8

- Allow an instance overlay to disable an inherited Discord transport identity with exact `discord: false`, while rejecting all other Discord overrides (#132).

## 2026.8.7

- Allow a second ordinary Minime deployment to share one canonical behavior
  configuration and live context while isolating identity and writable runtime
  state; add a minimal authenticated ordinary-turn trigger input, route verified
  Alertmanager summaries through its native retry path with zero direct notices,
  bound runtime doctor's optional sanitized unavailable notice in its existing
  transition state, and remove the historical worker product and its
  worker-only attestation machinery (#132).

## 2026.8.6

- Suspend active Telegram native drafts before package-owned delivery echoes or
  same-topic reactions reach steering, preserving topic isolation and
  exactly-once permanent final delivery (#181).

## 2026.8.5

- Expose the serving bot instance identity, fail fast on duplicate or foreign
  runtime ownership, drain accepted work before releasing ownership, and alert
  on sustained Telegram or Discord media-pipeline failures while liveness is
  still healthy (#166).

## 2026.8.4

- Add an optional hot-reloaded plain-text recognition glossary to the existing
  local Whisper path, with deterministic deduplication and a conservative
  whole-term prompt bound while preserving exact unprompted behavior when the
  glossary is absent or empty (#63).

## 2026.8.3

- Bind every interactive lane to one verified Pi-authored transcript ID and
  absolute path, migrate legacy ID-only records without rewriting transcripts,
  and rotate one unavailable binding with a durable direct notice while
  automatically replaying the triggering message (#174).

## 2026.8.2

- Move interactive file-delivery guidance from repeated user prompts into one
  static capability-aware Pi context directive, with the per-session outbox
  path supplied through `MINIME_OUTBOX` while preserving native context and
  existing post-response delivery (#151).

## 2026.8.1

- Keep active Pi turns and queued per-session work alive past the resident-session idle timeout, then begin a fresh idle window at the accepted turn's terminal settlement boundary (#172).

## 2026.8.0

- Add first-party, data-preserving Knowledge Git synchronization that converges
  clean committed local/remote v2 histories through an isolated validated
  candidate, retains page variants and structural provenance, regenerates the
  derived index, preserves recovery refs until convergence, and fails closed on
  non-Knowledge conflicts (#184).

## 2026.7.44

- Pause an active Telegram native draft after an interleaved message in the same
  topic, preserving acknowledged steering, ordered fallback, and exactly-once
  permanent delivery without replaying the animated draft (#181).

## 2026.7.43

- Keep the dedicated Ops conversation compatible with the ChatGPT Codex
  Responses transport by omitting its unsupported output-token parameter while
  retaining a fixed fail-closed streamed-output ceiling (#132).

## 2026.7.42

- Add bounded natural Russian text and local voice conversation, readable task
  narratives, and safe ID-less steering to the independently supervised Ops
  Telegram channel while preserving deterministic commands and incident-first
  process custody (#132).

## 2026.7.41

- Keep Ops intake and status available when one report receipt is externally
  ambiguous, retain quiet retryable noncritical alert delivery and independent
  critical delivery, and retire removed cron terminal metrics through canonical
  sync with an end-to-end recovery/result-report regression (#173).

## 2026.7.40

- Add managed byte-preserving Knowledge archive/restore operations with complete
  structural logging, active-index/search removal, and fixed weekly 40 KiB to
  30 KiB maintenance for closed, old, non-mixed process records (#128).

## 2026.7.39

- Expose one bounded terminal outcome per logical cron run through monotonic
  success/failure counters, latest-run timestamps, and stable Prometheus alerts;
  support stripped agent-declared unresolved failures while moving generic
  failure grouping, repeats, and recovery to Alertmanager (#103).

## 2026.7.38

- Continue a reasoning-only `stopReason=length` turn after successful Pi 0.82.1
  threshold compaction, while preserving queued steering, truthful terminal
  diagnostics, exactly-once final delivery, and session history without
  persisted continuation control (#64).

## 2026.7.37

- Deliver ordinary Telegram corrections at Pi's native active-turn steering
  boundary through a correlated child-lifecycle gate, while retaining ordered
  fallback and media ownership on rejection, settlement, write failure, or
  child exit without changing idle debounce, passive steering, or Discord
  behavior (#125).

## 2026.7.36

- Keep Telegram DM drafts alive through long tool gaps, hold leading
  `NO_REPLY` sentinels, preserve a typing fallback, order ordinary draft
  settlement before final delivery, and keep long draft tails valid and
  current without weakening bounded scheduler or final-message guarantees
  (#149).

## 2026.7.35

- Upgrade the package-owned Pi runtime to 0.82.1 and grammY to 1.45.1 while
  preserving package-owned RPC, session, extension, Telegram, recovery, and
  rollback contracts (#126).
- Use Pi's supported OAuth APIs for Codex web search with abort-safe credential
  resolution, and accept upstream bounded compaction-summary retries as
  nonterminal exactly-once lifecycle activity (#98, #126).

## 2026.7.34

- Preserve Unicode letters and numbers in Knowledge search tokens so Cyrillic
  queries retain punctuation-insensitive, case-folded, order-independent
  all-token matching at existing corpus-scale latency (#127).

## 2026.7.33

- Bound the package test suite and every Node test, emit actionable timeout
  diagnostics, and clean the owned process group on every terminal path so a
  stalled test cannot leave release validation running indefinitely (#79).

## 2026.7.32

- Prefer a stable official Node runtime for bot and cron launch wrappers while
  retaining PATH fallback and an explicit runtime-root override, and ship a
  checksum-, signature-, and trust-verified install, upgrade, rollback, process
  verification, and manual TCC-consent procedure (#41).

## 2026.7.31

- Remove the superseded recovery supervisor and capsule surface after migration
  to package-owned bot slots (#58).

## 2026.7.30

- Keep non-activation slot staging from reconciling pending selector
  transitions, and assemble frozen nested dependency closures for the first
  relocation cutover (#58, #137).

## 2026.7.29

- Make bot slots self-contained with the installed dependency closure, recover
  interrupted selector transitions, keep rollback independent of a corrupt
  active release, and prune abandoned staging copies (#58).

## 2026.7.28

- Add a package-owned, manifest-verified bot release-slot helper with atomic
  current/previous selection, fully offline rollback, and pruning of
  unreferenced releases (#58, #133).

## 2026.7.27

- Route every Alertmanager firing group through one generic Ops incident with
  schema-v6 typed agent results, deterministic fresh absence and five-minute
  stability verification, bounded redacted reports, and unchanged approval
  gates. Trusted embeddings must add the incident monitoring readers, use the
  validator-v2 authorization snapshot, and initialize direct schema-v6 task
  construction with `agentResult: null` (#58).
- Add opt-in forward-first delivery to the Node-independent Alertmanager
  webhook with exact source verification, authenticated Ops forwarding,
  retry-preserving native fallback, and required critical dual delivery (#58).

## 2026.7.26

- Clamp future Prometheus availability sample timestamps to trusted local query time so small host/VM clock skew cannot invalidate deterministic Ops verification (#122).

## 2026.7.25

- Accept clean trusted operational Pi successes without exact HTTP telemetry while keeping background tasks and confirmed provider-quota recovery strict (#119).

## 2026.7.24

- Keep Ops Pi session IDs within the Codex 64-character transport limit and durably reset pre-fix overlength sessions before provider launch (#116).

## 2026.7.23

- Let trusted operational ops-worker sources attempt without initial quota-headroom admission while preserving reset-aware recovery after a real provider quota response (#113).

## 2026.7.22

- Allow bounded recovery prerequisite version probes enough time to complete on a heavily loaded host instead of failing after five seconds (#58).

## 2026.7.21

- Make ops-worker attempts and quota probes inherit the normalized primary-agent model and thinking level instead of silently falling back to the package defaults (#58).

## 2026.7.20

- Exclude exact generated Python directories (`.venv`, `.pytest_cache`, and `__pycache__`) from effective skill packages, and accept configured extensions that use `node:vm` and explicitly manifested `acorn` runtime resources while preserving fail-closed immutable snapshot resolution (#58).

## 2026.7.19

- Extend the default Ask Agent child deadline to avoid false timeout failures (#99, #100).
- Add and harden inactive-by-default ops-worker lifecycle custody, continuous authorization, primary context/capability parity, quota admission, typed verification, and schema v4 migration (#58, #101, #102).
- Add durable operator steering and controls, authenticated Alertmanager intake, package-owned availability contracts, reliable Telegram reporting, and the deterministic ADR-099 fault lab (#58, #104).

## 2026.7.18

- Isolate cron-runner tests from ambient production log, health-metric, and control-workspace paths by resolving their environment at call time (#76).
- Preserve failed cron output and generation-failure notices in a durable single-slot-per-cron outbox with bounded retries, pickup-first redelivery, and explicit terminal evidence (#65).
- Defer launchd cron creates, updates, and deletes while jobs are active or their activity is unknown, and retry transient replacement and rollback bootstrap races (#62).

## 2026.7.17

- Treat semantically identical launchd cron plists as unchanged despite XML formatting or dictionary-key order differences, while failing safely on malformed parser output and preserving scalar types and array order.

## 2026.7.16

- Preserve an explicit validated cron runner during launchd cron generation and sync, including atomic release-slot selectors, narrow unchanged/create planning, and fail-closed zero-write validation.
- Add the inactive-by-default ADR-094 ops-worker core with strict task envelopes, atomic state/audit persistence, deterministic scheduling, bounded process supervision, and no production registrations or activation.

## 2026.7.15

- Replace Tavily with one package-owned Codex subscription OAuth `web_search` across interactive, delegated, cron, workflow, and recovery runtimes.
- Remove `web_fetch`, Tavily credentials, monitoring, incidents, metrics, and fallback paths; use the host-installed official `agent-browser` workflow for direct and rendered pages.

## 2026.7.14

- Strip the known trailing `Продолжение следует` ASR artifact at the shared transcription boundary while preserving legitimate occurrences and existing empty-transcript handling.

## 2026.7.13

- Accept Tavily `/usage` payloads with a nullable per-key limit while preserving strict account plan/PAYGO validation, successful sampling, and quota metrics.

## 2026.7.12

- Keep Tavily as the sole provider for `web_search` and `web_fetch` while adding five-minute quota sampling, durable acknowledgement-driven exhaustion incidents, and bounded recovery verification.
- Expose sanitized Tavily quota diagnostics and Prometheus metrics, including distinct credential, rate-limit, plan/PAYGO exhaustion, provider-outage, and extraction failures.

## 2026.7.11

- Make LLM cron jobs inherit the selected agent's normalized model for both context assembly and Pi execution instead of using a stale package-level pin.
- Reject blank agent model configuration and add regression coverage for agent-specific cron model isolation and spawn consistency.

## 2026.7.10

- Pre-seed a canonical owner-only Pi transcript before launching a fresh recovery session, avoiding Pi lazy-transcript startup deadlock before the first assistant turn.
- Verify the exact session ID and path through RPC before binding the incident generation while preserving exact resume, replacement, fencing, workspace-alias, and process-cleanup behavior.

## 2026.7.9

- Decouple internal recovery-agent lookup from unrelated transport secret materialization so the host-native recovery runner can bind its dedicated agent in a restricted environment.
- Preserve merged configuration and selected-agent validation without weakening recovery runner secret isolation.

## 2026.7.8

- Add the host-native recovery supervisor foundation with durable authenticated intake, incident correlation and fencing, deterministic verification, static controls, outboxes, automatic native fallback, bounded event retention, and stale-telemetry deferral.
- Add the full iterative same-user Pi recovery fixer with exact per-generation session resume, crash-safe action reconciliation, recoverable quarantine, independently verified outcomes, and durable detailed incident reports.
- Add independent two-slot recovery capsule and offline bot rollback tooling, plus an inert zero-capability root-helper protocol scaffold.

## 2026.7.7

- Preserve active Telegram work during connectivity loss by treating an unreachable API as degraded state instead of restarting the process.
- Consume delayed Telegram updates retained by Telegram while keeping Discord's existing stale-message policy unchanged.
- Let grammY own short polling retries and add a bounded recovery window before a reachable stalled poller can restart.

## 2026.7.6

- Resolve every package-owned Pi process through the shipped 0.80.6 CLI and exact-pin all Pi runtime packages, removing dependence on a global `pi` executable.
- Finalize accepted Pi RPC turns on `agent_settled` so retry, compaction, and continuation remain inside one terminal lifecycle while preserving errors, metrics, steering, and delivery authority.
- Fail closed with correlated cancellation for unsupported blocking extension UI dialogs, including startup-time requests, so sessions cannot wedge before registration.
- Exact-pin grammY 1.44.0 without enabling Rich Messages or changing the existing draft scheduler.

## 2026.7.5

- Track real Telegram `getUpdates` progress so healthy quiet polling remains stable while stalled polling or API failure still triggers one bounded launchd recovery.
- Add Node-independent host-native Telegram alert delivery, Alertmanager webhook handling, runtime health checks, launchd/config examples, and a monitoring recovery runbook.
- Harden monitoring secret isolation, request deadlines, deduplication, corrupt-state recovery, bounded concurrency, and cross-version media retry tests.

## 2026.7.4

- Reject saturated debounce/collect queue input with bounded user-visible notices and queue-rejection metrics instead of silently dropping messages.
- Retry transient media downloads with bounded backoff, cleanup, redacted stage-specific diagnostics, and consistent Telegram/Discord failure replies.
- Coalesce and throttle Telegram DM drafts with one in-flight request, `retry_after` pauses, typing coordination, bounded cleanup, and separate cosmetic-throttling metrics.

## 2026.7.3

- Make long-message delivery splitting Unicode-safe and locale-independent, preserving Cyrillic and non-BMP characters while enforcing Telegram's UTF-16 message limit.

## 2026.7.2

- Log and notify bounded diagnostics for failing script-mode crons by wrapping captured stdout/stderr and process metadata in cron failure diagnostics.

## 2026.7.1

- Auto-reconnect active Pi sessions when an agent's configured model or thinking level changes, while preserving the stored Pi session id/context.
- Persist session runtime metadata (`provider`, `model`, `thinking`) for observability and log stored-session resumes under updated runtime config.

## 2026.7.0

- Allow satellite agent workspaces to load trusted shared platform rules through a narrow `.claude/rules/platform` symlink to the configured main workspace platform rules directory.
- Keep arbitrary out-of-workspace symlinks blocked and add regression coverage for trusted, untrusted, and cache invalidation paths.

## 2026.6.3

- Normalize Codex WebSocket 1009/message-too-big transport failures into Pi-recognized context overflow recovery so oversized Codex requests trigger compaction instead of retry loops.
- Preserve real request-too-large diagnostics in fallback errors and avoid stale Pi child/stdout reuse after overflow fallback.

## 2026.6.2

- Add first-party `ask_agent` Pi extension for trusted full-agent inter-agent questions.
- Add `askAgent` config, trusted Pi session agent identity env propagation, target context spawn, bounded timeout/error handling, and regression coverage.

## 2026.6.1

- Fix Pi RPC prompt-response context-overflow recovery: failed prompt responses with `context_length_exceeded` now defer to Pi compaction/continuation instead of surfacing the intermediate provider error.
- Add regression coverage for prompt-response overflow recovery, compaction failure, EOF fallback, non-retryable overflow, stateless calls, and non-string errors.

## 2026.6.0

- Fix Pi RPC context-overflow recovery relay: intermediate pre-compaction `agent_end` records no longer silently finalize Telegram turns before post-compaction output arrives.
- Surface terminal Pi RPC error-only `agent_end` records as visible errors instead of sending nothing.
- Add regression coverage for overflow retry, failed compaction, EOF fallback, explicit non-retry overflow, and relay reset handling.

- Imported the bot package into the public `minime-bot` repository.
- Documented the package-root architecture: runtime code and Pi extensions live
  in this package, while production config and agent workspace state live in an
  external control workspace.
- Documented the package CLI, workspace selection through `--workspace` or
  `MINIME_CONTROL_WORKSPACE_ROOT`, and the validation commands for pull
  requests.
- Clarified that the current runtime path is Pi/Codex based.
