# Quiet Telegram project intake

Quiet intake is off by default. Set `quietIntake` in the canonical Primary
configuration or its local override. Instance overlays ignore this setting
from both the base and the overlay. Use a full Primary restart for changes
to the source, activation, destination, or digest model. Telegram binding
reloads keep the running scope fixed. Changing the digest model or thinking
level preserves pending records for the same source and target.

```yaml
quietIntake:
  chatId: -7
  agentId: main
  activationUtc: "2026-11-30T00:00:00Z"
  stateDir: /absolute/private/runtime/quiet-intake
  projectPage: wiki/pages/project/example.md
```

Use the configured chat-wide group binding and an existing Knowledge v2 project
page in the intended local agent's private workspace. The group and every
effective topic route must address that agent and require a mention or reply.
Choose a dedicated user-owned runtime directory with an existing parent,
outside the package, control workspace, all local agent workspaces, repositories, and backups. Its mode must be
0700 and intake files use 0600. The operator controls backup exclusion and
the target workspace's privacy.

The cutoff is the Telegram timestamp in UTC. Only messages strictly after
the cutoff second qualify. Keep it fixed across normal restarts and supply
a fresh cutoff for intentional re-enablement. Use `quietIntake: false` to
disable. Clear any residual raw state from the old dedicated directory after
the stopped or disabled Primary is confirmed, since its expiry timer will
have stopped.

## Verify the Primary target

Use the absolute Node and package paths resolved from the exact **Main**
service identity by the installed deployment resolver, together with that
service's effective control/config inputs. Resolve them for the nightly
invocation independently of the cron runner's package selector. The examples assume the
canonical `config.yaml` in the Main control workspace and the same Pi
subscription profile that Main uses.

```sh
MAIN_NODE=/absolute/main-node/bin/node
MAIN_CLI=/absolute/main-package/dist/cli.js
MAIN_CONTROL=/absolute/main-control
env -u MINIME_CONFIG_PATH -u MINIME_INSTANCE_CONFIG_PATH \
  "$MAIN_NODE" "$MAIN_CLI" workspace validate --workspace "$MAIN_CONTROL"
env -u MINIME_CONFIG_PATH -u MINIME_INSTANCE_CONFIG_PATH \
  "$MAIN_NODE" "$MAIN_CLI" quiet-intake preflight --workspace "$MAIN_CONTROL"
env -u MINIME_CONFIG_PATH -u MINIME_INSTANCE_CONFIG_PATH \
  "$MAIN_NODE" "$MAIN_CLI" quiet-intake status --workspace "$MAIN_CONTROL"
```

If Main uses an explicit canonical config path, set `MINIME_CONFIG_PATH` to
that exact path in all three commands and in the nightly step. Match Main's
`HOME` or `PI_CODING_AGENT_DIR` for Pi authentication. Preflight checks the
managed project, state location, existing subscription setup and Telegram
ordinary-message capability with `getMe`, `getChat` and `getChatMember`. Administrative
membership or membership with privacy mode disabled qualifies. Preflight
does not change Telegram access, start polling, send a message, or request
model inference. A disabled privacy flag describes the bot setting. Telegram
can require the bot to be re-added before a changed setting takes effect
in an existing group. Preflight leaves group membership untouched and can
only verify the reported capability. [Telegram Bot Features](https://core.telegram.org/bots/features#privacy-mode)

After the authorized full restart, verify the Main executable and effective
config, and check `pollObserved` and `pollingProcessAlive` in `status`. The
first means the matching configuration observed a successful poll. The second
means that process is still alive. A naturally occurring receipt is separately
evidenced by an increase in `pending` or `settled`. If none arrives, report the
capability and poll evidence with real capture still unverified. No test post
is needed. Status prints counts, readiness, and bounded loss indicators.

## Existing Main nightly job

Run one quiet intake step in the existing **private Main nightly workflow**,
using the executable and config resolved for Main. Leave the job's existing
schedule and runner selector in place.

```sh
env -u MINIME_CONFIG_PATH -u MINIME_INSTANCE_CONFIG_PATH \
  "$MAIN_NODE" "$MAIN_CLI" quiet-intake consume --workspace "$MAIN_CONTROL" \
  >/dev/null 2>&1
```

Check the command's exit status. On nonzero, report a short sanitized
failure in the existing private report and make its final nonempty line
exactly `[[MINIME_CRON_UNRESOLVED_V1]]`. That is the existing nightly LLM
cron failure signal. For diagnosis, an operator can run `status`; it reports
pending `losses` and the most recent nonzero `lastReportedLosses` after
consumption acknowledges them. The retained counters contain no source or
model content. A direct operator `consume` invocation prints only a bounded stage
and counts. The nightly parent needs only the status code.

The poller takes new identified human text, captions, and supported text
in the current rich message. Addressed messages also use their existing
conversation path. Ordinary messages in this group bypass draft, preview,
session and media handling. Authorized local commands still use their
existing handlers. A bare Telegram command contributes no source prose.
For other leading commands, only the following prose is eligible.
Bot senders, anonymous/chat senders, automatic forwards, media without text,
edits and deletions are outside the nightly text intake. Parent content, quotes,
forward metadata and attachments stay outside the nightly intake record. Telegram pending
updates already delivered to the poller are eligible subject to the cutoff
and age limit. Delivery during downtime is best effort and there is no
post-acknowledgment backfill.

The spool holds up to 48 pending messages per active scope of at most 2,400
UTF-8 bytes each. The directory holds up to 192 records including short-lived
redelivery receipts. At the directory limit, a new active record can reclaim
an inactive receipt or an inactive pending record. Evicting inactive pending
input increments the rejection count. Records
expire 72 hours after the Telegram timestamp. The first received copy wins.
Expired, oversized, unreadable and over-capacity input has bounded loss
diagnostics. A brief state-lock conflict is retried in the poller before it
advances the Telegram offset. Persistent capture failures leave addressed
conversation routing available and produce a bounded warning and error
count when state can be written.

The nightly step sends eligible batch prose and up to 24 KiB of project
context to the destination agent model through the package's pinned Pi
runtime and existing subscription. The context favors recent eligible prose.
Older material outside that window may fall outside semantic deduplication.
The projection omits fenced and indented code, sensitive sections and
recognizable credential or identifier spans. Telegram phone-number, email,
mention, URL, code and spoiler entities are omitted from stored source
text. Ordinary punctuation, emoji alongside prose, and dates are preserved. The isolated Pi process uses an
in-memory session with tools, extensions, ambient context and appended
profile instructions disabled.

The model distinguishes plans, proposals, confirmations, and corrections
and cites source IDs from the current chunk. One run takes a fixed snapshot
and processes its oldest records in chunks of up to eight. A result at the
12-fact limit, an explicit overflow, or malformed JSON halves the current
chunk. A single source that still overflows or returns a malformed result
is settled as rejected. Individual unsafe facts and sources with no eligible
prose are counted as rejections. Other valid facts can still be written.
Duplicate facts coalesce. The run is bounded by ten turns and a two-minute
model budget. It reports incomplete processing when it reaches those
limits and retains the unprocessed records for another run.

The managed writer verifies each append before removing the corresponding
raw records. Persisted source receipts allow crash replay without another
append. An explicit no-facts result settles its chunk. Pending records
remain eligible until expiry. The intake creates no raw Knowledge archive.

## Use two documents in one addressed request

In the configured quiet-intake group, upload two separate, uncaptioned documents
without an album or mention. Then send one standalone message to the bot in the
same topic. The uploader must send both documents and the request. These
examples use `@examplebot` as the bot's username.

- `@examplebot add both to the trip calendar`
- `@examplebot add both documents to the trip calendar`
- `@examplebot внеси оба в календарь поездки`
- `@examplebot внеси оба документа в календарь поездки`
- `@examplebot добавь оба в календарь поездки`
- `@examplebot добавь оба документа в календарь поездки`

The whole text must match one of these forms, ignoring case, bold or italic
formatting, and optional final `.` or `!`. In Russian, both verbs accept the optional word `документа`. A forum
topic service reply is allowed. Ordinary replies, quotes, forwards, and
unrelated addressed requests follow the existing routing rules.

Exactly two eligible uploads must precede the request. Unsupported or oversized
uploads still count when checking for ambiguity. The bot keeps up to 64 recent
entries and redelivery receipts in process memory. Entries expire after 15
minutes and are dropped during periodic cleanup. A live
eviction temporarily blocks pairing until the evicted entry would expire.
Only uploads received after activation and this process's start are eligible.
Accepted requests claim both uploads once. If processing fails, send a fresh
pair before retrying. The requesting uploader can send `/stop` in the same
topic before the request reaches the agent. Replying to the original request
selects that request for cancellation.

Supported receipts have one identifiable itinerary section, with a heading
such as `Flight itinerary`, `Your flights`, `Маршрут перелёта` or `Ваши рейсы`.
A separate section such as `Fare and payment`, `Payment details`,
`Important information` or `Данные об оплате` marks the end. Each leg starts
with `Flight` or `Рейс` and a flight number, followed by its labeled departure
and arrival. The rest of the receipt can contain ordinary booking and payment
details. This example shows an excerpt of a supported receipt.

```text
E-ticket receipt
Booking status: Confirmed

Flight itinerary
All times are local to the respective airports.
Flight NX 413
Departs: New York (JFK), Thu, Dec 10, 2026 at 9:00 AM
Arrives: Los Angeles (LAX), 10 December 2026 at 12:00 PM

Fare and payment
```

Endpoints need one three-letter airport code each and dates with a year. The
recognizer accepts ISO dates, day-first dates with English or Russian month
names, and English month-first dates such as `Dec 10, 2026`. It checks any
printed English weekday abbreviation against the date. Times can use `HH:MM`
or AM/PM. An endpoint can include `Z` or a numeric UTC offset. When the
itinerary explicitly says times are local to the respective airports, the bot
passes the printed times as airport-local values. The bot checks connection
order when both times are local to the same airport. Main resolves airport-local
times, checks that printed places agree with their airport codes, and verifies
printed offsets and chronology before a calendar write.

A source may include up to four complete legs. Compact text starting with
`Itinerary` and paired `Departure:` and `Arrival:` lines with printed offsets
also works. Multiple itinerary sections, unmatched or out-of-section legs,
duplicate flight numbers from the same airport on the same departure date,
ambiguous dates or timezone semantics, and inconsistent evidence produce a
clarification without a calendar action.

Supported types are UTF-8 `text/plain` and unencrypted text-layer
`application/pdf`. PDFs require existing `pdfinfo` and `pdftotext` executables
on `PATH`, support at most four pages, and require a text layer on each page.
When PDF tools are unavailable, wait for both uploads to expire before
uploading a new pair.
Scans, blank-text pages, encrypted PDFs and unsupported layouts
require a supported text export. Downloads obey the smaller of the configured
media cap and 4 MiB for the pair, with at most 16 KiB of extracted text per
source. The bot accepts at most two pending or preparing pairs per process.
An ordered standalone queue slot has up to 45 seconds for waiting, preparation
and handoff, shortened if an upload expires sooner. Handoff requires the
workspace that was opted in at bot startup.

The bot downloads the uploads only after an eligible request, processes them in
memory, and sends the selected endpoint evidence by stdin to the isolated,
tool-free Pi extractor. Receipt booking references, passenger details and
payment prose outside that evidence stay out of the extractor and the handoff. This
uses the configured local agent's Codex subscription and the pinned adapter
requests `store: false`. The bot validates the extractor's evidence against
both source documents and sends only bounded itinerary fields to the local
agent in one turn. The agent applies its normal calendar identity, permission,
and endpoint checks. Files, raw document text and source evidence are kept out
of local artifacts and the conversation transcript. Nightly text and caption
intake continues as before.
