# Quiet Telegram project intake

Quiet intake is off by default. Set `quietIntake` in the canonical Primary
configuration or its local override. Instance overlays ignore this setting
from both the base and the overlay. Use a full Primary restart for changes
to the source, activation, destination, or digest model. Telegram binding
reloads keep the running scope fixed.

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
outside the package, workspaces, repositories, and backups. Its mode must be
0700 and intake files use 0600. The operator controls backup exclusion and
the target workspace's privacy.

The cutoff is the Telegram timestamp in UTC. Only messages strictly after
the cutoff second qualify. Keep it fixed across normal restarts and supply
a fresh cutoff for intentional re-enablement. Use `quietIntake: false` to
disable. Clear any residual raw state from the old dedicated directory after
the stopped or disabled Primary is confirmed, since its expiry timer will
have stopped.

## Verify the Primary target

Use the absolute executable from the runtime resolved for **Main** and the
effective Main control/config inputs. Resolve those from Main's deployment
before activation. The nightly job may run via a different package selector,
so pin this step independently of the cron runner. The examples assume the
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
model inference. [Telegram Bots FAQ](https://core.telegram.org/bots/faq#what-messages-will-my-bot-get)

After the authorized full restart, verify the Main executable and effective
config, and check `pollObserved` and `pollingProcessAlive` in `status`. The
first means the matching configuration observed a successful poll. The second
means that process is still alive. A naturally occurring receipt is separately
evidenced by an increase in `pending` or `settled`. If none arrives, report the
capability and poll evidence with real capture still unverified. No test post
is needed. Status prints counts, readiness, and bounded loss indicators.

## Existing Main nightly job

Run one quiet intake step in the existing **private Main nightly workflow**,
using its fixed Main executable and config. Leave the job's existing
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
bounded expiry, rejection, and error counts before consumption acknowledges
them. A direct operator `consume` invocation prints only a bounded stage
and counts. The nightly parent needs only the status code.

The poller takes new identified human text, captions, and supported text
in the current rich message. Addressed messages also use their existing
conversation path. Ordinary messages in this group bypass draft, preview,
session and media handling. Bot commands still use their authorized handlers.
Bot senders, anonymous/chat senders, automatic forwards, media without text,
edits and deletions are outside intake. Parent content, quotes, forward
metadata and attachments stay outside the intake record. Telegram pending
updates already delivered to the poller are eligible subject to the cutoff
and age limit. Delivery during downtime is best effort and there is no
post-acknowledgment backfill.

The spool holds up to 48 pending messages of at most 2,400 UTF-8 bytes each
and 192 total records including short-lived redelivery receipts. Records
expire 72 hours after the Telegram timestamp. The first received copy wins.
Expired, oversized, unreadable and over-capacity input has bounded loss
diagnostics. Spool failures leave addressed conversation routing available.

The nightly step sends the current batch and project context (up to 24 KiB of eligible prose) to the
destination agent model through the package's pinned Pi runtime using the
existing subscription. The isolated process runs with an in-memory session
and tools, extensions and ambient context disabled. It synthesizes only
supported new project facts and checks citations against the batch. The
managed writer appends attributed facts to the existing page and verifies
the write before removing raw records. Persisted source receipts allow
crash replay without another append. An explicit no-facts result also
settles the batch. Failed batches remain eligible until expiry. The intake
creates no raw Knowledge archive.
