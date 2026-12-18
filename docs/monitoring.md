# Host-native monitoring and Telegram alerts

The package includes a Python-standard-library alert path that does not load
Node or package JavaScript:

- `scripts/monitoring_native.py` resolves one secret and sends Telegram
  `sendMessage` requests;
- `scripts/alertmanager_webhook.py` receives loopback Alertmanager webhooks;
- `scripts/runtime_doctor.py` independently checks the bot and its monitoring
  stack once per launchd interval.

The files under `examples/monitoring/` are templates, not deployment defaults.
Copy them outside the package and replace every placeholder. Keep the package
checkout, installed package, control workspace, and runtime state in distinct
locations.

## Runtime compatibility boundary

The current package pins its package-owned Pi runtime to 1.10.0 and grammY to
1.46.0. Pi owns bounded summarization retries. Its
`summarization_retry_scheduled`, `summarization_retry_attempt_start`, and
`summarization_retry_finished` records are continued stream activity, not a
terminal result or a reason for host monitoring to restart the bot;
`agent_settled` remains the accepted-turn terminal boundary.

The upstream OpenAI GPT-5.6 model metadata reports a 272K (272,000-token)
context window, so earlier compaction is expected and is not a degraded-runtime
signal by itself. grammY polling, delivery, draft, topic, media/upload,
retry/connectivity, and cancellation metrics retain their existing meaning.
This upgrade does not add a Minime-owned compaction retry, classify the
reasoning-only `stopReason=length` case as fixed, adopt new Bot API features, or
change production monitoring, deployment, restart, or rollback configuration.

## Codex subscription quota and web search

`web_search` uses Pi's existing `openai-codex` subscription OAuth and active
model through one fixed Codex Responses endpoint. Transient timeout, rate-limit,
transport/5xx, and invalid provider-response failures retry for at most ten
minutes, honoring `Retry-After` when present and stopping on caller
cancellation. Bounded warnings identify retry scheduling and exhaustion with
attempt, delay, and elapsed values only. They never include query text, URLs,
provider bodies, raw headers, OAuth data, or credentials.

The tool does not own a credential file, billing integration, durable incident
state, provider fallback, package concurrency quota, or provider-specific
Prometheus metric family. After terminal failure or retry exhaustion, the
calling model receives the last bounded classification and owns any alternative.

`minime-codex-quota-sampler` and Telegram/Discord `/status` use one shared
GET-only reader for `https://chatgpt.com/backend-api/wham/usage`, following the
[official Codex backend client](https://github.com/openai/codex/blob/main/codex-rs/backend-client/src/client/rate_limit_resets.rs).
It resolves the existing Pi `openai-codex` OAuth with `ModelRuntime.create`
(`modelsPath: null`, `refreshOnCreate: false`, `allowModelNetwork: false`) and
`getAuth`, requires the resolved source to be `OAuth`, and obtains the account
claim from the resolved JWT. It does not launch Pi inference or Codex app-server.
Exhausted allowance is valid quota data and does not block this GET.

The whole read, including OAuth and response body, has a deadline: three seconds
for status and 20 seconds by default for the sampler (`--timeout-ms` or
`CODEX_QUOTA_TIMEOUT_MS` overrides the sampler deadline). Concurrent refreshes
within a process share one in-flight read per cache/metrics target. Discord
defers its interaction before awaiting the refresh. Status never opens an agent
session. A failed read preserves the last successful sample and usage metrics;
status explicitly shows cached age and refresh failure, even for a recent sample.
Diagnostics contain fixed classifications, never provider bodies or auth errors.

The existing state path (`CODEX_QUOTA_STATE_FILE`, otherwise the selected control
workspace's `.tmp/codex-quota-state.json`) and textfile directory selection
(`CODEX_QUOTA_TEXTFILE_DIR`, `NODE_EXPORTER_TEXTFILE_DIR`, then the writable
node-exporter default) are retained. The sampler still requires a textfile
directory. `--model`, `--prompt`, `--pi-bin`, and `--sampler-cwd` are accepted
and ignored for invocation compatibility; their former environment settings are
also ignored. `--dry-run` resolves paths without OAuth or a request.

Snapshots retain only plan/quota metadata and `families`, each with an `id`,
optional name/metered feature and allowance flags, and `primary`/`secondary`
windows containing actual `durationSeconds`, usage and reset time. Null or
zero-filled empty windows are omitted. Acquisition parses the GET JSON response.
The retained header parser discovers `x-{family}-primary/secondary-*` and
`x-{family}-limit-name` for callers that explicitly load the compatibility
`extensions/pi/codex-usage.ts` provider-response capture hook; the sampler does
not load that hook. Legacy positional cache entries remain readable as primary/secondary with unknown durations;
status never derives durations from position or plan.

The `codex_usage.prom` textfile exposes these gauges:

- `codex_usage_window_percent{family,window}` for reported usage;
- `codex_usage_window_duration_seconds{family,window}` only for known durations;
- `codex_usage_window_reset_timestamp{family,window}` only for known resets;
- existing `codex_usage_last_success_timestamp` and `codex_usage_info` metadata.

The existing `codex_usage_probe.prom` retains
`codex_usage_last_attempt_timestamp` and `codex_usage_probe_success`. Failure
updates attempt telemetry without advancing last success. The legacy
`codex_usage_5h_percent`/`codex_usage_5h_reset_timestamp` and
`codex_usage_weekly_percent`/`codex_usage_weekly_reset_timestamp` gauges are emitted
only when a default-family window actually reports 18,000 or 604,800 seconds,
regardless of its slot. Missing windows/durations produce no legacy series,
not a false zero. Both metrics textfiles are written with mode `0644` for
collectors running under another UID; quota state is `0600` on both successful
and failed refreshes. Consumers of those legacy series must tolerate absence and
use the dynamic gauges for other families/durations. The package does not
change external alert rules or alert policy.

Direct URL reads and browser automation do not go through `web_search`.
Bash-capable full agents use the host `agent-browser` executable (`read` for
agent-readable text, or `open` followed by `snapshot` for browser state). The
[README host workflow](../README.md#codex-web-search-and-direct-url-workflows)
documents the required Homebrew installation, minimum version, first-time
browser setup, doctor check, and manual no-pin upgrade policy. Search-only roles
do not receive Bash solely for URL access.

## Bot runtime identity, startup ownership, and media degradation

The bot publishes three package-owned metric families for runtime ownership and
terminal media health:

- `minime_bot_instance_info{user,home,slot,pid} 1` identifies the process that
  owns the metrics listener. Identity is resolved once at startup from the OS
  username and home, decimal process ID, and either a non-empty
  `MINIME_BOT_SLOT` or the real working-directory basename.
- `minime_bot_startup_conflicts_total{reason}` counts a closed conflict reason:
  `instance_lock_held`, `foreign_media_owner`, `unsafe_media_root`,
  `metrics_port_in_use`, or `duplicate_telegram_polling`.
- `minime_media_pipeline_errors_total{transport,media_type,stage}` counts one
  terminal user-visible failure after internal retries finish. `transport` is
  `telegram` or `discord`; media types are Telegram
  `voice|photo|document|animation|video|video_note|audio|sticker` and Discord
  `image|voice`; stages are
  `metadata|download|size-limit|conversion|transcription|empty-transcript`.
  Discord counts independently failed attachments. These counters are
  process-local event counts, not durable upstream-update deduplication.

The identity labels are deliberate local diagnostics, not general-purpose
cardinality dimensions. There is one identity series per serving process, but
PID and slot changes create a new time series across replacements. Restrict the
metrics endpoint and Prometheus access accordingly. Conflict and media labels
are closed sets: paths, tokens, chat/session/user identities, URLs, and error
text must never be added to them.

Before either conversational transport starts, the process inspects an existing
media root without creating, changing, traversing, or deleting it. A symlink,
non-directory, unreadable root, or root owned by another UID is a fatal startup
conflict; a missing root is allowed. The process then claims hashed media-root
and Telegram-token-fingerprint resources in deterministic order under an
owner-only OS-temporary namespace. Raw resources are never stored in lock
names. Partial acquisition rolls back, stale recovery validates both PID and
process-start identity when available, and release removes only the exact
nonce/inode claim still owned by the process.

Metrics binding is awaited before transports start. An occupied configured
address is `metrics_port_in_use`: the contender logs the conflict, releases its
claims, and exits non-zero instead of retrying while a scrape silently reaches
another listener. Supervisors should retry the complete process after the prior
owner has quiesced. During graceful replacement the old owner first stops new
Telegram/Discord work and watchdogs, drains sessions and queue/media cleanup,
stops metrics and remaining sessions, and releases runtime claims last. The
process-exit hook performs only ownership-checked best-effort release.

Every conflict log is exactly searchable by its bounded marker:

```text
MINIME_STARTUP_GUARD_CONFLICT reason=<reason>
```

No resource, token, identity, owner ID, path, or underlying error is appended.
A Telegram 409 increments and logs `duplicate_telegram_polling` once per caught
polling attempt while retaining the bounded handoff retry behavior.

A fatal conflict before the contender owns the configured metrics port cannot
make that contender's in-memory conflict counter scrape-visible. The counter is
observable when the serving process itself sees the conflict, notably Telegram
409 attempts. For pre-bind failures, alert on target down, missing identity, or
an installation-specific unexpected identity, and use the stable log marker for
the conflict reason. Do not treat the conflict counter as durable evidence.

The public `MinimeBotInstanceIdentityMissing` rule selects each UP
`job="minime-bot"` target that has no `minime_bot_instance_info` series joined
on `job,instance`. This detects a foreign or older listener that still answers
the scrape. `MinimeBotMediaPipelineDegraded` sums the ten-minute counter
increase by `job,instance,transport`, fires at three failures only while that
same target remains UP, and has a five-minute pending period. Its alert identity
does not retain PID, stage, or media type. `MinimeBotMetricsDown` remains the
separate target-down signal.

Expected user, home, and slot values are deployment policy and therefore do not
belong in the public rules. An external configuration can define one selector
per target using placeholders like this, replacing every placeholder only in
the private installation:

```yaml
- alert: MinimeBotUnexpectedInstanceIdentity
  expr: |
    (up{job="JOB_PLACEHOLDER",instance="INSTANCE_PLACEHOLDER"} == 1)
      unless on (job, instance)
    (minime_bot_instance_info{
      job="JOB_PLACEHOLDER",
      instance="INSTANCE_PLACEHOLDER",
      user="USER_PLACEHOLDER",
      home="HOME_PLACEHOLDER",
      slot="SLOT_PLACEHOLDER"
    } == 1)
  for: 5m
```

Keep `job` and `instance` on the expected series join so simultaneous targets
are evaluated independently. Validate the public rules and their multi-target,
counter-reset, target-down, and rolling-window fixtures with:

```sh
promtool test rules examples/monitoring/minime.rules.test.yml
```

## Terminal cron health contract

Each completed new logical cron run publishes one restart-safe terminal
classification through the node-exporter textfile collector. Exit state, both
counters, and the last-run timestamp share one atomic terminal snapshot; the
separate success timestamp snapshot changes only after success. The public
contract has four metric families:

- `minime_cron_last_exit_code{cron}` is zero for the latest success and
  non-zero for the latest failure;
- `minime_cron_last_success_timestamp{cron}` is updated only by success;
- `minime_cron_runs_total{cron,outcome="success|failure"}` increments exactly
  one closed outcome for each logical invocation;
- `minime_cron_last_run_timestamp_seconds{cron}` is the timestamp of the latest
  terminal classification.

The runner writes these snapshots to
`/opt/homebrew/var/node_exporter/textfile` by default.
`CRON_HEALTH_TEXTFILE_DIR` selects a different directory. The selected
directory must be writable by the runner and must be the same host directory
that node-exporter's textfile collector scans, or be mapped to it by the active
container bind mount. Canonical launchd cron sync persists this selection in
generated cron plists and, when pruning an inactive removed or disabled cron,
retires only that cron identity's exact terminal snapshots.

Terminal metric persistence is fail-closed. A directory, lock, prior-state
read, or snapshot-write failure is emitted on standard error and makes the
runner non-zero rather than allowing a successful process status against an
older terminal snapshot.

Only the bounded configured cron name and the closed `success` or `failure`
outcome are labels. Exit values, timestamps, diagnostics, run IDs,
destinations, and identities are not labels. Counter resets do not change an
alert identity.

For an LLM cron, the exact standalone final non-empty line
`[[MINIME_CRON_UNRESOLVED_V1]]` declares that the clean report still contains
an unresolved finding. The runner removes that line before normal
retry/outbox delivery, then records a logical failure and exits non-zero. A
marker embedded in prose, quoted, repeated, or followed by another non-empty
line is delivered unchanged. Script cron output is never marker-classified.

The cron runner appends versioned diagnostic events to
`$LOG_DIR/cron-diagnostics.jsonl` and enforces mode `0600` on the file. Its
allowlisted metadata and bounded, control-character-sanitized,
secret/URI-redacted final output or controlled failure summaries provide
execution, fresh-delivery, and replay evidence without prompts, commands,
configuration/environment objects, raw child diagnostics, or stacks. Use
`runId` to correlate one invocation and
`originalRunId` on replay events to locate the run that created the pending
output. Rotation belongs to the deployment, which must apply a
copytruncate-compatible policy to this exact file so concurrent cron appenders
remain safe; the package does not provide rotation.

The example `MinimeCronTerminalFailure` rule joins non-zero exit state to an
existing terminal timestamp by `cron`. Its five-minute `for` period suppresses
brief evaluation churn, and its five-minute future tolerance rejects
materially future-dated timestamps. The rule intentionally has no schedule-age
threshold: an old non-zero terminal result remains firing until a successful
run replaces it.

`MinimeCronTelemetryIncomplete` reports an exit series whose terminal
timestamp is missing or materially future-dated. Missing both series remains
unobservable, so the rule does not invent a cron or an incident. Both alerts
inherit only `cron` and add fixed `severity`, `component`, and `failure_class`
labels. The Alertmanager example groups by `alertname` and `cron`, repeats a
continuing incident every four hours, and sends resolved transitions.

Execution failures do not send a second generic `Cron FAIL` notification.
Prometheus owns terminal evaluation, while Alertmanager owns incident
grouping, deduplication, repeats, and recovery delivery. Generated-output
retry/outbox behavior and the admin fallback for delivery-path failures remain
separate and unchanged. An old queued `failure-notice` record encountered
after upgrade is discarded without delivery.

Pickup-only outbox preflight failures and deferred redelivery attempts happen
before a new logical cron run begins. They exit non-zero without changing
last-exit, last-run, last-success, or counter series; use their JSONL replay
attempts/dispositions, existing bounded `OUTBOX` cron-log evidence, and process
status for diagnosis.

Run the deterministic rule fixture from the package root:

```sh
promtool test rules examples/monitoring/minime.rules.test.yml
```

For rollout, first merge the example rules and Alertmanager route into the
external active configuration without replacing unrelated rules or routes.
Run the pinned production `promtool`, validate the active Alertmanager and
Compose configuration and current bind mounts, then reload or recreate only
the required monitoring services. Verify targets, loaded rules, routing, and
native monitoring health before deploying the package that removes direct
generic failure delivery. Confirm that a controlled run exposes all four cron
metric families through Prometheus from the selected textfile directory.
Finally, run controlled installed-artifact success, failure, and recovery cases
and confirm the stable alert group, resolved transition, four-hour repeat
contract, bounded metrics, and absence of a duplicate direct failure message.

## Prerequisites

The native helpers require Python 3.9 or newer. The encrypted-secret path also
requires SOPS. Resolve SOPS to an absolute executable path and set
`MINIME_SOPS_EXECUTABLE`; the launchd examples intentionally keep
`PATH=/usr/bin:/bin` so Node is not reachable. Before bootstrap, validate the
same executables the plist will use:

```sh
/usr/bin/python3 --version
test -x /PATH/TO/sops
env -i PATH=/usr/bin:/bin /PATH/TO/sops --version
```

## Secret and destination contract

Set `MINIME_TELEGRAM_CHAT_ID` and optionally
`MINIME_TELEGRAM_THREAD_ID`. Supply the token either in the intentionally named
`MINIME_TELEGRAM_BOT_TOKEN` environment variable or with both
`MINIME_TELEGRAM_SOPS_FILE` and `MINIME_TELEGRAM_SOPS_KEY`. The key is a dotted
identifier such as `telegram.bot_token`.

The SOPS path executes only `sops -d --extract <expression> <file>`, captures
the result in memory, and rejects malformed keys. It never performs a whole
file decrypt. Do not put the token in command arguments, plist files, logs, or
test fixtures. The default Telegram API is the official HTTPS origin. Every
`MINIME_TELEGRAM_API_BASE` override is test-only and requires
`MINIME_TELEGRAM_ALLOW_INSECURE_TEST_API=1`; overrides with credentials,
paths, queries, or fragments are rejected. Neither variable may be set in
production.
The delivery CLI accepts `--timeout` (default 8 seconds, maximum 30) and
`--attempts` (default 3, maximum 10). Messages are limited to Telegram's 4,096
UTF-16-unit text boundary. The per-attempt timeout is an absolute deadline for
DNS resolution, connection establishment, headers, and the response body.

Validate delivery before installing services:

```sh
/usr/bin/python3 scripts/monitoring_native.py \
  --chat-id DESTINATION_PLACEHOLDER --message "synthetic monitoring test"
```

## Ordinary bot trigger input

The opt-in trigger input is part of the ordinary `minime-bot` process and
release. It is disabled unless the bot configuration, or its allowlisted
instance overlay, contains the complete section:

```yaml
triggerInput:
  port: 9466
  host: 127.0.0.1
  path: /trigger
  bearerSopsKey: triggerInput.bearer
  chatId: <deployment-chat-id>
  threadId: <optional-topic-id>
```

The host defaults to `127.0.0.1` and accepts only `127.0.0.1`, `::1`, or
`localhost`; the path defaults to `/trigger`. Configure exactly one of
`bearerSopsKey` or `bearerEnv`; the resolved bearer must contain 16–8,192
printable ASCII bytes. `chatId` and optional `threadId` must resolve to an
existing Telegram binding, and an enabled input requires a resolved Telegram
token. Partial configuration fails startup instead of exposing a listener that
cannot start an ordinary turn. The
[second ordinary deployment](../README.md#second-ordinary-deployment) keeps the
listener port, credential reference, and delivery identity in its instance
overlay while both deployments continue to read one canonical behavior
configuration.

The only route is an authenticated `POST <path>` with
`Content-Type: application/json` and exactly this payload shape:

```json
{"source":"runtime-doctor","text":"bounded human-readable evidence"}
```

`source` is a lowercase ASCII slug of at most 32 letters, digits, and hyphens.
`text` is non-empty and limited to 4,096 UTF-16 units, and the complete body is
limited to 16 KiB. The response body is one status word with no identifier:
`202` accepted; `429` queue saturated or shutting down; `400` malformed; `401`
unauthorized; `404` wrong path; `405` wrong method; `413` too large; or `415`
wrong content type.

Acceptance frames the evidence and enqueues it once through the existing
ordinary `MessageQueue`, binding, and persistent agent session. The input owns
no trigger IDs, source schema, task, persistence, separate queue,
retry/custody state, lifecycle, status/result API, authorization policy, or
reporting surface. The calling source owns retry, deduplication, and transition
state; the ordinary full agent retains its existing safety and external-action
boundaries.

## Alertmanager webhook installation

Copy `examples/monitoring/ai.minime.alertmanager-webhook.plist`, fill its
placeholders, lint it with `plutil -lint`, copy it to
`~/Library/LaunchAgents`, then use `launchctl bootstrap gui/$(id -u) <plist>`.
Keep the listener on loopback. Configure the container-to-host route separately
and restrict it with the host firewall where appropriate.

The webhook flags are `--host` (default `127.0.0.1`), `--port` (default 9876),
`--path` (default `/alertmanager`), `--max-body` (default 256 KiB), and
`--body-timeout` (default 5 seconds, capped at 30). Optional bridge flags are
`--trigger-input-url`, `--alertmanager-url`, and `--bridge-timeout` (default 5
seconds, capped at 30). `GET /healthz` is its local readiness endpoint. Only
IPv4 loopback or `localhost` bind hosts are accepted.
`MINIME_WEBHOOK_HOST`, `MINIME_WEBHOOK_PORT`, and `MINIME_WEBHOOK_PATH` provide
the corresponding launchd environment settings. The body timeout is an
absolute input deadline, and the receiver caps concurrent requests so slow
local clients cannot create unbounded request threads.

The monitoring sources share these trigger-input settings:

- `MINIME_TRIGGER_INPUT_URL` is the complete loopback HTTP trigger URL.
- `MINIME_TRIGGER_INPUT_SOPS_FILE` and `MINIME_TRIGGER_INPUT_SOPS_KEY` identify
  its bearer in SOPS. The key uses the same dotted-identifier grammar as the
  Telegram key.

Alertmanager bridge mode additionally requires `MINIME_ALERTMANAGER_URL`, a
loopback HTTP base URL with no credentials, query, fragment, or non-root path.
Optional `MINIME_BRIDGE_TIMEOUT` sets the source-query and trigger-forward
deadline above zero and no more than 30 seconds. Partial settings, a timeout by
itself, or a non-loopback URL fail startup without logging configured values.
The named bearer is decrypted alone into memory and never appears in arguments,
logs, errors, or payloads. Setting none of the bridge variables preserves the
existing native-only Telegram behavior for a single-instance installation.

Bridge validation accepts up to 1,024 alerts within the 256 KiB input ceiling.
It never forwards that Alertmanager body. It sends only
`{"source":"alertmanager","text":<bounded summary>}` to the ordinary trigger
input, with the summary limited to 4,096 UTF-16 units. An empty `groupLabels`
map is valid for an ungrouped route. Valid UTF-8 group-label names are quoted in
Prometheus and Alertmanager matchers when they are not legacy-compatible names.

For a firing delivery, the webhook queries Alertmanager's loopback grouped API
with exact receiver and group-label filters. One returned group must contain
every de-duplicated delivered firing identity: labels, `startsAt`, and the
fingerprint when supplied. For a resolved-only delivery, the same exact query
must succeed and every delivered resolved identity must be absent. Therefore a
verified firing or recovery forwards its bounded summary and starts an ordinary
agent turn. A stale or forged mismatch is acknowledged without forwarding.
Query failures, timeouts, trigger rejection, and trigger outages return 503 so
Alertmanager retains and retries the group using its native delivery semantics.

Bridge mode has no direct incident-delivery path. Critical and noncritical
firing and resolved summaries all use the same verified trigger route. There is
no native Telegram duplicate after acceptance, no raw/full fallback on source
verification or forwarding failure, and no per-group retry state in the
webhook. Alertmanager selects the approved zero control-path-notice outcome;
the retryable response is the only failure signal. Process-local batch
deduplication still retains at most 1,024 successful digests for one hour and
resets on restart.

Merge the example Alertmanager receiver into the active configuration rather
than replacing operator configuration. Validate the active configuration,
then recreate the service from its current Compose project:

```sh
docker compose config
docker compose up -d --force-recreate alertmanager prometheus
```

Do not use `docker start` on stale containers: it does not apply current bind
mounts or configuration. After recreation, verify Prometheus health, targets,
loaded rules and firing state, then Alertmanager health, loaded configuration,
routing and notification status. Check that each configured bind mount points
to the intended current file.

With bridge mode disabled, post controlled synthetic firing and resolved
Alertmanager payloads using placeholder labels and confirm one Telegram message
for each transition. Repost the same payload to confirm batch deduplication.

Validate bridge mode with a real controlled group that is current in the
queried Alertmanager; an arbitrary manually posted firing body is intentionally
treated as stale unless its exact group is current. Confirm that verified
firing and resolved-only deliveries each reach the trigger input once, stale
firing and still-active resolved identities are acknowledged without
forwarding, and query or trigger failure stays quiet on Telegram while returning
503. Large batches are summarized within the shared 4,096-unit boundary.

In native-only mode, Telegram lines append `cron=<sanitized-name>` when the
alert has a `cron` label, for both firing and resolved transitions. For an alert
without a supplied fingerprint, that sanitized cron value also participates in
the fallback identity. Alerts without a `cron` label retain the previous
message and fallback-identity format.

## Runtime doctor installation

Copy and fill `examples/monitoring/ai.minime.runtime-doctor.plist`. Its generic
five-minute `StartInterval` may be adjusted after testing. The doctor runs once;
launchd supplies repetition. Configure only checks
that exist in the installation:

- `MINIME_DOCTOR_LAUNCHD_LABEL` checks a running launchd service;
- `MINIME_DOCTOR_BOT_METRICS_URL`, `MINIME_DOCTOR_PROMETHEUS_URL`, and
  `MINIME_DOCTOR_ALERTMANAGER_URL` check bounded HTTP health;
- `MINIME_DOCTOR_NODE_EXECUTABLE`, `MINIME_DOCTOR_NODE_BASELINE_PATH`, and
  `MINIME_DOCTOR_NODE_BASELINE_VERSION` detect missing or drifted Node;
- `MINIME_DOCTOR_RUNTIME_STATE_PATH` and `MINIME_DOCTOR_RUNTIME_MAX_AGE`
  check deployment freshness from a regular file;
- optional `MINIME_DOCTOR_TCC_STATUS_PATH` consumes a small regular-file,
  non-prompting external signal containing `granted` or `denied`; absent,
  oversized, or non-regular inputs are reported as unknown.

`MINIME_DOCTOR_TIMEOUT` bounds subprocess and HTTP checks (default 5 seconds,
maximum 30), and `MINIME_DOCTOR_LAUNCHCTL` may select the launchctl executable
(default `/bin/launchctl`). `MINIME_DOCTOR_LOG_PATH` enables a 256 KB rotating
log with three backups. `MINIME_DOCTOR_RUNTIME_MAX_AGE` defaults to 3,600
seconds. All health URLs must be HTTP(S) URLs with a host.

When all three shared `MINIME_TRIGGER_INPUT_*` settings are present, the doctor
posts `{"source":"runtime-doctor","text":<incident summary>}` to that loopback
input. It does not also send the incident through Telegram, and trigger failure
never falls back to the raw incident. When all three settings are absent, direct
Telegram transition delivery remains unchanged. A partial or non-loopback
trigger configuration fails before checks run.

`MINIME_DOCTOR_STATE_PATH` is required. Incident state is bounded,
regular-file versioned JSON written atomically with mode 0600. Identical
failures are suppressed, a changed failure set is notified once, and a return
to health sends one recovery.
In trigger mode, this same document may carry one pending transition using
`fromIncidents`, `toIncidents`, a consecutive-failure count saturated at three,
and `noticeSent`. The exact pending transition survives process restart; a
changed transition resets its count and notice decision. Successful trigger
acceptance commits `toIncidents` and removes all pending fields.

After three failed deliveries of a firing transition, the doctor may send the
single sanitized reserve-control-path-unavailable notice through the configured
Telegram destination. It atomically records `noticeSent` before that attempt,
so restart or notice-delivery failure cannot duplicate it. Recovered
transitions send no such notice. This state-backed boundary is the only direct
trigger-mode message and contains neither the incident summary nor configured
values.
Corrupt state is replaced without notifying on that run to prevent a storm.
The next run can notify an active incident from the repaired baseline. An
adjacent process-owned advisory lock suppresses overlapping invocations and is
automatically released after abnormal process exit. Configure
`MINIME_DOCTOR_LOG_PATH` for a bounded rotating log; logs contain stable codes,
not configured paths, endpoints, destinations, payloads, or secrets.

The example plists use `/usr/bin/python3`, an absolute SOPS executable, and a
Node-free `PATH=/usr/bin:/bin`. To prove independence, temporarily point the bot's Node
check at an unavailable synthetic path, stop the monitoring containers, and
run the doctor. Telegram delivery must still work. Restore health and run it
again to confirm exactly one recovery. The doctor never reads or edits TCC
databases and must not be used to trigger permission prompts.

## Diagnostics and recovery

If notifications stop, test the native delivery CLI first, then inspect the
webhook HTTP status and bounded logs. Validate the SOPS binary can extract only
the configured key without printing its value. Check launchd with
`launchctl print`, then verify Prometheus targets and rules and Alertmanager
routing. Revalidate Compose configuration before recreating services.

Bridge-only rollback keeps native delivery live: remove all three shared
trigger-input settings plus `MINIME_ALERTMANAGER_URL` (and optional
`MINIME_BRIDGE_TIMEOUT`) together, restart the webhook, and verify a controlled
native notification. No Alertmanager receiver change is needed because the
same Node-independent webhook remains its receiver. Removing all three shared
settings from runtime doctor likewise restores its direct Telegram path.

Full monitoring rollback is additive: boot out and remove the two copied
launchd plists, remove the added Alertmanager receiver/routing and Prometheus
rule/scrape entries, and recreate the monitoring services from the validated
prior configuration. Removing these helpers does not change the bot runtime.
