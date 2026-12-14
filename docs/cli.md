# CLI reference

Run the native `kizuki` executable from the [local build](native-build.md), or invoke from a clone:

```bash
bun packages/cli/src/main.ts <verb> [options]
bun packages/cli/src/main.ts help
bun packages/cli/src/main.ts help <verb>
```

The compiled CLI uses the same commands. `kizuki <verb> --help` also prints
command help without opening a vault. `npm i -g kizuki` is not supported.

Global option: `--vault <path|name>` on every verb. User config is
`$KIZUKI_CONFIG`, else `$XDG_CONFIG_HOME/kizuki/config.toml`, else
`$HOME/.config/kizuki/config.toml`. HOME and XDG paths must be absolute;
an unset environment fails closed instead of writing beside the working
directory. Vault aliases are `[A-Za-z][A-Za-z0-9_-]{0,63}`. Writes are
atomic under a lock. Port, model, budget, and sensitivity selection live
in `<vault>/.kizuki/serve.toml` and appear in `doctor`. The vault comes from
`--vault`, else `$KIZUKI_VAULT`, else `default_vault` in the user config. With
none of these a command exits with the three ways to set one and the
`kizuki init <path>` command that creates a vault.

Value options also accept `--key=value`, including `--vault=PATH`. Use that
form when a value starts with `--`; everything after the first `=` is the
literal value. A standalone `--` ends option parsing, including global
`--vault` extraction, so `kizuki query -- --example` searches for `--example`.
Repeated options or flags are errors, even across the two value spellings.
Flags such as `--json` never take a value. Command-specific empty values pass
to their command's validation; `--vault` requires a nonempty value. Missing
values and unknown options are usage errors.

`--json` prints a `kizuki.cli.<verb>/v1` envelope with `status`, `data`,
`degraded`, and `warnings`. Diagnostics stay on stderr. Stdout and stderr are
written completely before the process exits, so a document larger than the
pipe buffer reaches `| jq` or a hook whole; a reader that closes early ends
the output without an error.

Exit codes: `0` success, `1` runtime failure, `2` usage / unknown / retired
verb. Promised output is on stdout. Diagnostics go to stderr.

Retired verbs `review`, `promote`, and `reject` exit 2 and point at `audit`,
`undo`, and `tell`. They are not listed as live product.

Binding design for autonomous canon is [RFC 0002](../rfcs/0002-autonomous-canon.md).
This page documents the verbs that exist on this revision.

## app

```text
usage: kizuki app [--no-open] [--no-service]
```

Opens the bundled private local app on a random `127.0.0.1` port. It is a
client of the existing Core and does not start another writer. `--no-open`
starts the diagnostic host without launching a browser; the printed address
alone is not an authenticated session. `--no-service` opts out of installing
the native background service on first-run setup. This is not an OS
application installer. See [the local app](local-app.md).

## init

```text
usage: kizuki init <path> [--default | --no-default] [--no-service] [--adopt] [--dry-run]
```

Creates a vault, writes a vault identity marker, writes `default_vault`
unless `--no-default`, and installs `kizuki serve` as a user service when
a supervisor is present. `--no-service` records an opt-out. With no
supervisor, prints the exact `serve` command. A non-empty directory that
is not already a vault is refused unless `--adopt` is set; `--dry-run`
prints the adoption inventory and writes nothing. Initializing or adopting
an existing owned directory makes the vault root private (`0700`) before
writing control files; refusal and dry runs preserve its permissions.
Later verbs refuse a
directory that is not a Kizuki vault. Control paths are created owner-only
(`0700` / `0600`). Generated `CANON.md` and `SCHEMA.md` carry
`kizuki.doctrine/v2`; untouched historical templates are upgraded, and
owner edits are left in place.

Init ensures the vault's root `.gitignore` contains an effective
`/.kizuki/` exclusion, preserving owner entries and adding the rule after
later inclusion rules when needed. Repeated init keeps it idempotent.
In an enclosing Git repository, init and dry runs refuse already tracked
`.kizuki` entries or an unreadable Git index before writing vault files.
The owner must resolve tracked control files before retrying; init never
changes Git's index or history. Git must be available for this check.

## import

```text
usage: kizuki import <connector> --source PATH [--policy FILE --expected-revision N --operation-id ID]
```

Enrolls a `none`-mode file source and backfills it to exhaustion only with an active
source grant permitting capture. The three policy options must appear together;
they apply explicit consent before reading content. Without a grant, import
enrolls the source, refuses capture, and prints the source key and grant command. For local
Beeper messages, use `connect beeper` followed by `backfill beeper`.
Use `import beacon --source /absolute/path/runtime.jsonl` for an explicitly
selected Beacon agent-run snapshot; see [format, consent and limits](beacon-import.md).
An import runs alongside the serve daemon: see
[Running commands while the daemon writes](#running-commands-while-the-daemon-writes).

## connect

Google Calendar supports `connect google-calendar --calendar CANONICAL_ID --fields summary,description,location,attendees,attachments [--source KEY | --new-source] [--json]`. Operator desktop app configuration and separate source consent are required; see [the native Calendar contract and limits](google-calendar.md). Use `--fields none` for baseline metadata and event-resource identity only. `primary` is refused; existing account/calendar/fields and recovery state are preserved during reauthorization.

Gmail, Google Calendar and X sign-in work on a headless server. When no system
browser opens (the opener is missing or fails) or with `--no-browser`, sign-in
prints the authorization address to stderr with the loopback callback port and
an `ssh -L PORT:127.0.0.1:PORT <host>` tunnel command, keeps waiting for the
callback and times out cleanly if it never arrives; see
[headless sign-in](connect.md#sign-in-on-a-headless-server).
`connect ics --url https://...` enrolls an https calendar feed as its own
source (ETag-validated re-reads; source consent is separate and required before
capture). `--url` cannot be combined with `--source`, and `--no-browser` is
refused for other connectors.

Gmail and Google Calendar accept `--new-source` for explicit additional enrollment; it cannot be combined with `--source KEY`. Duplicate account identities (Calendar: account plus canonical calendar) refuse even if fields differ or prior consent is revoked. Existing-source reauthorization preserves checkpoints and recovery state. New sources require separate grants; see the provider docs for bounds and refusal semantics.

```text
usage: kizuki connect [--list|status] [--json]
       kizuki connect <connector> --source PATH [--sensitivity public|personal|private]
       kizuki connect beeper --token-ref env:VAR|file:/absolute/path [--endpoint http://127.0.0.1:23373] [--sensitivity public|personal|private] [--json]
       kizuki connect imap [--source KEY] [--sensitivity public|personal|private]
       kizuki connect telegram [--source KEY] [--sensitivity public|personal|private] [--json]
       kizuki connect ics --url https://HOST/PATH.ics [--sensitivity public|personal|private] [--json]
       kizuki connect x-api --fields relationships,links,media|none --history-start RFC3339 [--source KEY | --new-source] [--no-browser] [--json]
       kizuki connect recover-x-api --source KEY --fields relationships,links,media|none --history-start RFC3339 [--no-browser] [--json]
       kizuki connect gmail --fields text,subjects,headers,labels,attachments [--source KEY | --new-source] [--no-browser] [--sensitivity public|personal|private] [--json]
       kizuki connect google-calendar --calendar CANONICAL_ID --fields summary,description,location,attendees,attachments|none [--source KEY | --new-source] [--no-browser] [--sensitivity public|personal|private] [--json]
```

Browse sources, inspect saved sync status, or enroll a source. Local Beeper
enrollment checks its authenticated Desktop API before saving a secret
reference. IMAP enrollment uses a local interactive prompt, ending with an
optional date floor, and stores its opaque connector state in the owner-only
connection-state store. File sources
remain supported. `connect telegram` uses native phone/code sign-in and
optional two-step verification in an interactive terminal. Project app
credentials are required; missing credentials refuse before any prompt or
network connection. Re-sign-in preserves account identity and history.
Gmail and Google Calendar use operator desktop clients and browser sign-in;
see the flags above and [connection setup](connect.md). Other account sign-in
connectors except X own-post API are not enrollable through this CLI. None of these sign-in paths
are live-account qualified.

`connect claude-code-sessions --source PATH` and `connect codex-sessions --source
PATH` enroll a folder of coding-agent transcripts as a none-mode local source;
see [Coding-session transcripts](connect.md#coding-session-transcripts) for what
is captured, what is dropped and the recommended consent policy.

Sensitivity is optional: trusted connector runs resolve each valid event
against that connection's default, floor, owner label, and source hint.
Hints cannot lower the connection policy. A legacy connection without a
recorded policy defaults to private. Direct unlabelled ledger writes remain
withheld, and changing policy does not relabel historical events.

## Source consent

Enrollment stores connection state; credentials never imply permission to use
captured evidence. New sources require an explicit owner grant. Existing retained
sources are not silently migrated. `connect status --source KEY --json` shows the
current grant, revision, policy digest, and physical purge blockers. All-source
`connect status` keeps sync state and consent state separate. Disconnect still
stops sync; revoking consent is a separate operation.

Save a policy you intend to authorize in a regular JSON file, at most 16 KiB,
without symlinks or secret fields. The file must belong to the effective user
and must not be group/world writable (`0600` preferred; `0644` allowed).
Each ancestor must be a real directory owned by root or the effective user,
without group/world write permission; root-owned sticky directories such as
`/tmp` are allowed. The bounded directory chain and open file are checked
before and after reading. This is a POSIX local-owner boundary: the same user
is trusted, and unsupported permission semantics are refused. For example, this policy permits local capture
and owner recall of text and its provenance:

```json
{
  "purposes": ["capture", "recall", "session", "derive"],
  "allowed_fields": ["text", "subjects", "attachments", "metadata"],
  "retention": "persistent_owned_until_revoked",
  "egress": "local_only",
  "sensitivity_floor": "private"
}
```

A policy may also carry two optional keys. Both are validated when you grant
and both are omitted from the stored policy when you leave them out, so an
existing grant reads back exactly as it was written.

- `sensitivity_default` (`public`, `personal` or `private`) is honoured only for
  the owner-mapped importers, `import-legacy-wiki` and `import-legacy-events`,
  whose per-record labels come from a mapping file you wrote. It sets the
  tier those labels may lower a record to, and it may not be below the
  connection's floor (`personal` for these importers). With it, a page the
  importer labelled `personal` is stored `personal`; a page labelled `private`,
  a page with no label, and a page the importer could not read stay `private`.
  Without it, or on any other connector, every record stays at the connector's
  own default, so nothing changes until you regrant. Withdrawing the key is not
  retroactive: it only returns records captured afterwards to the connector
  default, and events and claims already stored as `personal` stay `personal`.
  To re-tighten stored material, raise `sensitivity_floor` to `private`. Set `sensitivity_floor` to `personal` in
  the same policy, because the grant floor still raises every record to itself.
  Claims take their tier from the sources of their own provenance events, so
  one private source no longer raises the claims of another source of the
  same connector.
- `class_rules` is a list of `{ "path_glob": "06-execution/**", "class":
  "machine_exhaust" }` objects (`class` is `machine_exhaust` or `credential`; at
  most 32 rules). A rule marks every event of this source whose `source_record_id`
  or recorded `relpath` matches the glob (`*` stays inside a segment, `**` spans
  segments). Marks are recomputed for the source's stored events when a regrant
  changes the rules; that rescan runs inside the regrant, so on a source with
  a very large event count expect the regrant to take a while and other writers
  to wait. See [Withheld classes](agent-enrollment.md#withheld-classes).

Purposes are `capture`, `recall`, `session`, `correction`, `audit`, `derive`,
`extract`, and `export`; choose only the uses you authorize. Populated fields
outside `allowed_fields` refuse capture. `extract` does not make an untrusted
model local. There is currently no native local model capability in the CLI.
Managed `local_only` sources refuse extraction through the generic
OpenAI-compatible HTTP adapter, including loopback endpoints; granting
`extract` does not override that boundary. Owner recall remains available
without a model.

To authorize extraction through the one configured OpenAI-compatible model,
replace `local_only` with an exact destination object. `model_endpoint` is the
final chat-completions URL, while `[ports.llm].base_url` remains the configured
base. HTTPS is required except for explicit loopback local-model fixtures.
The endpoint and model must match the running host binding exactly after URL
canonicalization:

```json
{
  "purposes": ["capture", "recall", "derive", "extract"],
  "allowed_fields": ["text", "subjects", "attachments", "metadata"],
  "retention": "persistent_owned_until_revoked",
  "egress": {
    "model_endpoint": "https://models.example.test/v1/chat/completions",
    "model": "example-model",
    "external_retention": "provider_managed"
  },
  "sensitivity_floor": "private"
}
```

This consent covers one destination. It contains no secret and does not bind a
transport by itself. The trusted CLI host binds the actual configured model;
an endpoint path or model mismatch sends no source payload. Revocation stops
future calls and discards a result if policy changes while a call is pending.
Owned purge removes Kizuki's retained source and derived payload, but cannot
retract data already sent to a provider. Provider-side retention and deletion
remain governed by that provider.
Once a provider decision is durably journaled, a later narrowed or revoked
grant leaves that decision pending without resending source data or advancing
the extraction cursor. Restoring the required purpose, fields, and exact
destination lets a later pass file the original decision under its original
model reference; source purge removes affected pending derived work.
Export requires the explicit `export` purpose and refuses pending revocations.
A refused export names each source that blocks it (at most five, then a count)
and the fix: a source without the purpose gets the `connect grant` command with
its current revision, and a revoked source with its purge pending gets the
`connect resume-revocation` command. To make export work, add `"export"` to the
purposes of each named source and grant the edited policy at that revision.
Export never widens a grant by itself. Export ignores a disconnected source
that holds no exported event, whatever its grant state, and a purged grant never
blocks it. A source that holds events still needs the purpose or its purge.
Consent outlives the connection: `connect status`, `grant`, `revoke` and
`resume-revocation` work on a disconnected source, so its consent can be
inspected, widened for a backup or revoked without reconnecting it.

`kizuki backup` does not ask for the `export` purpose. The `export` purpose
governs a portable bundle that another consumer can read, and the source grant
already fixes what the vault may retain. A snapshot is not portable: only
`kizuki restore` reads it, it restores into the owner's custody and it holds
nothing the vault does not already hold under its retention. It still refuses
while a revocation is purging, because a second physical copy of a payload the
owner has revoked would outlive the purge, which erases only the live vault.

```bash
kizuki connect grant --source KEY --policy POLICY.json --expected-revision 0 --operation-id grant-1
kizuki connect status --source KEY --json
kizuki connect revoke --source KEY --expected-revision 1 --operation-id revoke-1
kizuki connect resume-revocation --source KEY --operation-id revoke-1 --json
```

Grant and revoke return durable operation receipts. Retrying the exact operation
returns its original receipt, including after restart; reusing its ID for changed
intent is refused. Supply the exact current revision for a new operation. Status
shows current state, which may be newer than a retried operation's receipt.

Grant, status, and revoke work without opening retrieval. Revocation commits
denial immediately. Physical purge is a separate resumable operation tied to the
same source and revoke ID; it inventories all known owned retrieval stores and
can retry a broken native generation without opening its SQL database. `purge=pending` / JSON `status=degraded` and exit 1 means it is **not
complete**. Any remaining payload or canon blocker remains explicit; retry cannot invent an erasure receipt. A source cannot be
regranted while its purge is pending. `purge=complete` is reported only from the
native completed state with no blockers. Local revocation does not delete the
upstream account or source file.

### Model egress and retention

On the `[ports.llm]` extraction path, a source's text leaves the machine only
when its active grant names a model endpoint and model (`egress` other than
`local_only`) and that endpoint and model are the configured `[ports.llm]`
model. `kizuki connect status` shows, for every source, that path only:

- **Egress**: `none` (no active consent), `local only`, or the endpoint host and
  model the grant names. A grant whose model is not the configured one is marked
  `(not the configured model)`; it cannot send anything until the configuration
  matches it.
- **Retention**: `none`, or the loosest retention class the grant accepts
  (`zero-retention`, `logged-no-training`, `logged-and-trained` or
  `provider-managed`). For a class other than `provider-managed`, and when the
  granted model is the configured one, it adds `model declares <class>` or
  `model declares nothing`, the class from `[ports.llm] retention`. Then come the
  provider controls the configured model asks the router to enforce
  (`[ports.llm.provider]`, for example `data_collection=deny zdr=true`) or `no
  provider controls requested`. Kizuki cannot see what a provider retains; the
  class is what the owner accepted and declared, not proof that retention is off.

A grant states the loosest class it accepts in `egress.external_retention`:
`zero_retention`, `logged_no_training`, `logged_and_trained` (strictest to
loosest) or `provider_managed`, which accepts any model and keeps every earlier
grant working unchanged. The configured model declares its own class in
`[ports.llm] retention`, and an undeclared model counts as `logged_and_trained`.
Text is sent only when the model's declared class is at least as strict as the
class the grant accepts; otherwise the source's events are held, not sent. A
configured System One judge is sent the same events and claims, so it needs the
same consent, and its destination differs from the model's. A grant names the
judge as its own pair beside the model, `judge_endpoint` (the judge's
`<base_url>/systemone`) and `judge_model`; both or neither, and a grant without
the pair keeps its earlier form and digest. With a judge configured and no pair
that matches it, the source's events are held, not sent and not filed as empty,
and `kizuki doctor` and `connect status` say `held` next to the source. The judge
declares no retention class, so the grant must accept `logged_and_trained` or
`provider_managed`. Use `connect grant --policy FILE` to supply this explicit
pair; the app's model-only permit action does not grant judge access. See
[`@kizuki/llm`](../packages/llm/README.md#retention-classes).

`connect status --json` reports the same view as `egress` on each connection
(`destination`, `host`, `model`, `retention`, `declared_retention`,
`provider_controls`, `configured`), and `connect status --source KEY` adds it to the consent line and
JSON. Provider controls are not part of the model binding that consent names; the
declared retention class is. See [`@kizuki/llm`](../packages/llm/README.md#provider-privacy-controls-portsllmprovider).

Before an extraction prompt reaches the `[ports.llm]` endpoint, it is scrubbed
of obvious secrets. Each match is replaced by `[redacted:<kind>]`, where kind is:

| Kind | What it matches |
| --- | --- |
| `pem` | A PEM block, including re-flowed headers. An unfinished block consumes only key-body lines, so a malformed field cannot swallow a packet. |
| `jwt` | Three dot-separated base64url segments starting `eyJ`. |
| `api_token` | `sk-`, `ghp_`/`gho_`/`ghu_`/`ghs_`/`ghr_`, `github_pat_`, `xox[abposr]-`, `AKIA` and `ASIA` shapes above a minimum length. |
| `bearer` | The value of an `Authorization: Bearer` header. |
| `secret_assignment` | A nonempty value in a shell, JSON or YAML field whose name contains `secret`, `token`, `password`, `passwd`, `api_key`, `private_key` or `credential`. The name stays. |
| `seed_phrase` | A run of 12 or more lowercase words of three to eight letters, separated by spaces, commas or single line breaks, that has a 12-word stretch with fewer than two common English function words. The whole run is redacted, so a phrase inside a sentence, one of 24 words, or one with a lead-in word such as `seed` or `phrase` is caught. A capital letter, digit, other punctuation, a blank line or a word of nine or more letters ends a run. |

The shared Core scrubber also recognizes Kizuki tokens, Stripe live, Google,
GitLab, npm and Slack app tokens, wrapped and percent-encoded credentials,
JSON/YAML secret fields, Basic/Token authorization (`authorization`) and URL
credentials for any scheme (`url_credentials`). Invisible format characters
and variation selectors are removed (`control` when counted separately).
These patterns also protect agent serving and coding-session capture.

The scrubber is a heuristic backstop with no dependency, not a guarantee. It
does not know your secrets: an unrecognized shape, a numbered or capitalized
phrase or a password in prose passes through. Known token counters such as
`max_tokens` and `token_count` keep numeric values of fewer than eight digits.
A prose run that
resembles a mnemonic, or a long list of plain lowercase words, is redacted. The ledger is never changed; only the copy
sent to the model is. The model's anchors into scrubbed text are moved back onto
the original record. The per-kind counts appear as `model.redacted` in each run
receipt, and are absent when nothing was redacted.

**The admission judge is a separate destination.** When
`[ports.systemone]` is configured, the extraction-path admission judge (typed
and legacy) receives the same scrubbed extraction text at its own `base_url`
(the default host is `api.typesafe.ai`), not at the `[ports.llm]` endpoint. Source
consent covers it only when the grant names it (`judge_endpoint`, `judge_model`,
above); `connect status` and `kizuki doctor` show whether it does. It is not
covered by `[ports.llm.provider]`. Scrubbing applies to it. Leave `[ports.systemone]`
unset to keep extraction text on the `[ports.llm]` destination alone. The judge
the reflex path uses is not scrubbed.

## backfill / sync

```text
usage: kizuki backfill <connector> [--source PATH|KEY]
usage: kizuki sync [connector] [--source PATH|KEY]
usage: kizuki sync CONNECTOR --source KEY --confirm-withdrawals N
```

Historical capture vs source refresh. Each selected connection is drained
until the connector reports exhaustion. `--source` requires an explicit
connector. A named connector with no rows exits `1` (`no_connections`).
One connection failure does not skip the rest.
Capture through `backfill`, plain `sync`, and `import` does not open the optional
retrieval engine, so an existing MCP retrieval session cannot block ingestion or
source-consent checks. These commands still refresh the local SQLite search
floor. `sync --once` runs the automation tick, with the sync rail's bounded
slice per source (see [serve](#serve)) instead of draining to exhaustion, and
retains its configured retrieval requirements.
Markdown-folder and wiki sources follow their source: a record that returns
after a deletion, or reverts to earlier text, is a new revision and not a
duplicate; a rename is one event; and a source that is migrated to another
device keeps its checkpoint (see [markdown sources](markdown-sources.md)).
The Beeper connector conservatively rescans available history on each completed
sync cycle to observe edits and explicit tombstones; unchanged records deduplicate.

### Held mass withdrawals

A markdown-folder or wiki source that would lose more than the larger of 20
records and 20 percent of its records in one pass is a likely unmounted, emptied
or half-restored root, not a decision. That pass emits no tombstones, prints
`error: mass_withdrawal_held: N of M`, and exits `1`. The same typed state shows
as `hold` (`{state, withdrawn, total}`, otherwise `null`) on the source in
`connect status [--source KEY] --json` and `doctor --json` (`connections[].hold`),
and as a `source-hold` line in `doctor`, which then reports `status=failed`.
Restoring the source clears it on the next sync. To accept the loss, run
`kizuki sync CONNECTOR --source KEY --confirm-withdrawals N` with the reported
count: it releases that run only, and a pass that would withdraw more than N
stays held. `--confirm-withdrawals` is refused without `--source` or with
anything but a positive whole number. See [markdown sources](markdown-sources.md)
and [legacy import](legacy-import.md).

### Running commands while the daemon writes

The serve daemon and an owner-invoked capture share one SQLite ledger, and
SQLite admits one writer at a time. Every ledger connection opens with a
bounded busy timeout, and a contended batch is retried within a bound, so
ordinary rail activity does not interrupt a bulk import or a read.

Each batch commits with its checkpoint before the next one is requested, so an
interrupted run resumes rather than replays; events already committed
deduplicate on the next pass. If a writer holds the ledger past every retry,
the command stops with `lease_held`, naming the process that holds the writer
lease and stating that running the same command again resumes from the last
checkpoint. `database is locked` is not an error this CLI reports.

`backfill`, `sync` and `import` are long writers. While they run they record
themselves as the running ingest, so the daemon and `doctor` can name them as the
holder, and while a serve daemon is running they release the ledger between
commits: after every 250 ms of writing they leave it free for 150 ms, which is
long enough for a waiting rail to take it. Without a daemon they do not slow
down. The daemon, for its part, treats a ledger it cannot outwait as a skipped
pass and never exits for it; see [the service
lifecycle](service-lifecycle.md#the-daemon-and-owner-commands-share-one-ledger).

## query

```text
usage: kizuki query <text> [--scope canon|ledger|all] [--limit N] [--json] [--degraded] [--full-text]
```

FTS floor. Ceiling is `private`. Unlabeled hits are withheld on stderr
(`withheld=N (no sensitivity label)`). A stale or partial index exits `1`
unless `--degraded` is set. Zero labeled hits and zero withheld prints
`0 hits` on stderr. With `--response-contract kizuki.envelope/v2`,
a text query reports incomplete retrieval on stderr even when it prints
hits. Structured callers can check `result.data.gaps` for
`retrieval_unavailable`, `coverage` or `budget`.

Ledger hits carry an excerpt of the captured record, at most 600 characters.
A cut excerpt ends with `…` in text output and has `"truncated": true` in
`--json`. `--full-text` returns whole records; a large capture then makes a
large document. Canon hits are unchanged.

Words are ANDed. A question of three or more words (it ends in `?` or starts
with a question or instruction word, and has no quotes or `*`) that matches
fewer than three records that way is retried on its content words: stopwords
drop out, inflected words match by stem, and a result must contain at least
60% of the distinct content words. `degraded` then carries `query-relaxed`,
and `--json` gives each hit a `coverage` between 0 and 1, the share of those
words it holds (a literal match is `1`); a caller that wants a stricter answer
thresholds it. A question nothing answers prints `0 hits` and reports
`query-no-match` rather than returning loose matches. A page whose title is the
whole query ranks first, and at close relevance a page the owner wrote ranks
above one the loop wrote (under `auto/`, a daily brief, or a `rollup`). One
result stands for one record: a capture that a returned canon page cites is not
listed beside it, and once a record is edited only its current capture is
searchable. The scan of withheld candidates is capped at 500 candidate identities in the owner audit sample, reported as
`scan-bound`. Agent selection filters sensitivity and live source policy before
matching; withheld evidence changes no agent diagnostic or ranking statistic.

Reads wait out ordinary daemon writes rather than failing: `query` and
`context` keep the owner access-audit writer on the same bounded busy timeout
as every other ledger connection, and report `lease_held` rather than a lock
error when a writer outlasts it.

Query and context reads never initialize or repair a vault. They retain the
required owner access-audit rows, while data queries use a logically query-only
ledger connection. SQLite may still update its WAL/SHM metadata. `init` creates
the baseline FTS index; a missing optional index stays missing and is reported
as degraded. An older or incomplete authoritative schema requires explicit
`kizuki init <path>` before reads can proceed.

`query` and `context` bind the configured retrieval engine when it is free and
the vault selects an embedding port (see
[Semantic retrieval](#semantic-retrieval-embedding-port)). A vector-capable
engine receives hybrid requests; otherwise reads use lexical ranking. A live host that holds the engine's writer lease (the daemon, an MCP
session) leaves the read on the authorized SQLite floor, reported as
`configured-engine-unavailable` and `retrieval-unavailable`. Whenever an
embedding port is configured and the answer did not rank by vector, it also
carries `retrieval-vector-unavailable`, so a lexical answer is never passed off
as a hybrid one. Other CLI reads and the local app declare a configured engine
unavailable without acquiring it. Unknown engine IDs still refuse.

## verify world

```text
usage: kizuki verify world --vault /absolute/offline-copy [--json]
```

Audit an offline, checkpointed copy without writes or model calls. The command
requires an explicit absolute path and refuses WAL, SHM and rollback-journal
sidecars. It reports PASS or FAIL for ledger schema/integrity, world provenance
and historical coverage, with exit 0 for all checks passing and 1 for failure.
See [World verification](world/verification.md) for the checks and their limits.
The weekly `verify-world` daemon rail records the same checks; doctor shows its
last result and age.

## doctor

```text
usage: kizuki doctor [--json] [--integrity]
```

Vault path, event count, claim counts (filed/live/written/unwritten) with a
`live_by_producer` split on the same line that separates `model_extracted`
claims from `deterministic_floor` (claims the deterministic floor staged
without a model: imported page mirrors, verbatim capture notes and entity
stubs; JSON: `claims.by_producer`), a separate `capture fan-out skipped=N
pending=M` line (JSON: `claims.capture_fanout`) that counts capture notes of
chat and email records closed out as `skipped` with reason
`message_capture_fanout` apart from the real unwritten claims, and names
`kizuki serve run doctor-sweep` while `pending` notes still wait to be closed,
live
claim ids (for `tell --claim`), leftover skipped rows, connections,
checkpoints (with the first error of each source's last run as `last_error`),
derived-index freshness, writer ROLE stamps, machine vs human
origin counts, calibration/liveness probes, receipts, holds, serve rails,
a `vector layer:` line (`off (no embedding model configured)`,
`configured (<port id>)`, `invalid (<reason>)`, `not in use (...)` when an
embedding port is configured but retrieval is not the embedded engine, or
`refused (...)` when the embedded engine turned the corpus away as over its
memory bound; read from `[ports] embedding`; JSON reports it as
`serve.stores.vector_layer`), and `canon writing: on|configured|unverified|off`. Off when no model is
configured. The default report runs SQLite `quick_check` and samples ledger
events. `--integrity`
also runs `PRAGMA integrity_check` on the vault ledger; JSON then reports
that result in `ledger.integrity_check` (otherwise `null`). Exit 1 when
the report is not ok. Successful CLI writes seal `.kizuki/ledger-mark` with
the accepted event total, including purge receipts. Reads preserve this file.
A ledger below its sealed floor waits up to 3 seconds for the store to land,
then fails with `vault ledger not ready` before reporting counts. Explicit
init also refuses a ledger below its existing floor. Missing or bounded
malformed private legacy marks remain unsealed until a successful write. After a folder import, expect live claims; the writer
still needs a model before those claims become pages. Loop creates land
under `auto/`; human pages stay where they are. A later claim for a target
that was already written under `auto/` edits that page instead of failing, and
the daemon's daily briefs (`dashboards/brief-YYYY-MM-DD.md`) count as machine
origin.

### What doctor says about the loop

A rail is judged by the work it has, not by whether its last runs changed
anything. It is down when it never ran, went stale, last failed, ended its last
five runs degraded or stopped without making progress, or ran five times in a
row with work waiting and produced nothing. Work waiting means, for `sync`: events past the extract
cursor that a source with a model grant would send, live claims the writer has
not written, and consented sources no run has reached (the first two only when
a model is configured, because extraction and canon writing need one). For
`retrieval-sweep` it means pending retrieval operations. For `embed-backfill`
it is the backlog the rail reports on its own receipts, and only when an
embedding port is configured. `brief`, `journal-prune`, `doctor-sweep` and
`purge-sweep` run on a schedule and are judged by staleness and failure only
(a stale or failed run, or the degraded streak). The degraded or stopped
streak applies to every rail except `doctor-sweep`, and only while the newest
receipt is not stale. A degraded run that applied retrieval records or removals,
or left fewer pending operations than the run before it, is a catch-up pass and
does not count, and neither does a sync pass that extracted or deduplicated
claims or skipped records: those shrink the backlog even when nothing new is
filed. The reasons a rail reports in `retrieval.degraded` are named like errors.
An idle rail is healthy however many runs changed nothing. The reason names the
cause: the failed run's error, the error most of the degraded or stopped runs
share, or the work that is waiting. The `doctor-sweep` rail records what
`serve status` would fail on, except what only the supervisor can know, as its
receipt's errors and marks itself `degraded`, so it never reads `ok` beside a
failed report. Its own degraded runs are not a fault of the rail. The same
rail also closes out capture notes that earlier revisions filed for chat and
email records (one per message, all on one `captures/<connector>/<day>` page):
each unwritten one becomes a `skipped` claim with `x-skip-reason:
message_capture_fanout`, is never deleted, creates no canon page, and is counted
as `captures_skipped` on the run receipt. Notes a receipt already wrote are left
alone. A busy writer or pending canon-write intent defers the repair until
recovery completes. Each batch commits its receipt progress with the skipped
claims; restart finishes receipt publication. These notes are excluded from
unwritten canon work even before the sweep, and a second run changes nothing.
Doctor reads the newest 2,000 sync receipts and the newest 200 of every other rail.

The model line reports the model the way the daemon's receipts do. From a shell
that lacks the daemon's secret, doctor cannot bind the model, so it prints what
the daemon did:

```text
canon writing: configured; daemon last_success=<ts|never> last_failure=<reason> at <ts> consecutive_failures=N
```

MCP `system_health` v2 uses the same extraction cursor and grant checks as
doctor. Only events visible to the caller count toward the 10,000-event limit.
At that limit, `counts_capped` is true. Earlier deferred items are separate.
Only an unrestricted owner sees the global `last_extracted_at` timestamp.

It says `unverified` only when the daemon has left no receipts for the
configured model. The `extraction` line shows the events waiting past the
extract cursor for a granted source (counted up to 10,000, shown as `N+`) and
`last_extracted_at`, the time a model claim was last recorded. When three
passes in a row were rejected as truncated, it adds the change to make: set
`[ports.llm] reasoning_effort` or raise `[extraction] max_output_tokens`. An
`egress` line names, for every source whose text may go to a model, the
endpoint host, the model and the retention class the grant accepts, for example
`retention=provider_managed` (the provider keeps sent text under its own policy)
or `retention=zero_retention` (the grant accepts only a model that declares zero
retention). When canon files cannot be
indexed, doctor prints `index-degraded` with the skipped paths (the first 16)
and their total; a canon page held out of the index by an open hold or write is
listed as `index-degraded` too, and a truncated canon walk is said aloud. The
`index-degraded` flag on query and context responses follows the derived stamp,
so it stays until the next `kizuki rebuild`. Each connection shows
`last_run_clean=yes|no`: the last run recorded no error. It does not say that
nothing is left to fetch, because the checkpoint does not keep whether the
source was exhausted. `--json` keeps `backfill_complete`, which only a finished
backfill run sets, beside `last_run_clean`. The closing `next:` line follows from
the structured top failure of a failed report and never suggests `kizuki tell`;
for a down rail it points at `kizuki serve status`, which only reads.

A `canon pages` line reports live pages, archived pages, the configured
ceiling and a state of `ok`, `near` (80 percent) or `full` (JSON:
`serve.canon`; `scan_limited` names a reached scan resource budget).
Archived pages are counted apart and do not count against the
ceiling. At `near` and `full` doctor fails and names the next step: raise
`[canon] max_live_pages` in `serve.toml`. At `full` the writer holds new pages
under the named state `canon_ceiling` while queries, context, rebuild, export,
purge and edits of existing pages keep working within scan resource budgets.
Growing writes that exceed those budgets refuse with `canon_scan_incomplete`
before publication. See
[canon capacity](canon-capacity.md).

Doctor names the fix when it can. A `serve.toml` that is not mode 600 stops the
model configuration from being read; the report then names the file's mode and
the `chmod 600` command instead of only saying the inspection is unavailable.
A canon write intent pending for more than 300 seconds fails doctor and
`serve status` with the pending receipt and `kizuki recover --json`; a write
that is still in flight is not flagged.

Doctor validates existing configuration and credentials without constructing a
model runtime. Pending model or connection-state journals remain untouched and
make the report degraded; inspecting the vault does not authorize recovery or
machine-identity adoption. Audit browsing and connection status likewise do not
initialize storage. A confirmed TUI undo closes its reader, acquires a writer
through Core's existing undo path, and then resumes inspection.

## tell

```text
usage: kizuki tell "<statement>" [--claim CLAIM_ID|--world-claim TOKEN] [--since TIME] [--until TIME] [--dry-run] [--json] [--verbose]
```

Owner correction. `--claim` names a **live** legacy claim; `--world-claim`
accepts the opaque claim token emitted by `kizuki world` for the current owner
namespace. The options are mutually exclusive. Rewrites affected canon in the
same pass. No model required. Prints an undo line when a receipt is minted.
While the loop is writing canon, `tell` waits up to 30 seconds for the writer,
which the loop lets go between pages, before it reports the writer busy.

## context

```text
usage: kizuki context [--purpose session|recall|correction|audit] [--budget N] [--query TEXT] [--since RFC3339] [--until RFC3339] [--task-event ID] [--task-integrity SHA256] [--json]
```

Purpose-scoped compilation of canon, graph, timeline, and working-knowledge
claims with provenance stamps and a token budget. A default `--purpose session`
packet starts with four bounded sections that answer what a fresh agent asks:
`owner` (identity facts with owner authority), `now` (current Situations and
recently recorded changes), `commitments` (open commitments) and `uncertain`
(contradictions and hedged statements). Each is read from authorized claims and
the world model and never inferred. An empty section is listed under
`not recorded` with its reason (`none_recorded`, `not_granted`, `unavailable` or
`budget`), and `--json` reports the same in `data.session`. The four sections
use at most half of the room after the header. Situations need the `world_view`
grant. Other purposes are unchanged. Same engine as MCP
`context_packet`. Does not write canon. Empty packets keep the machine header
on stdout and offer a next step on stderr. If gathering fails, the CLI returns
exit 1 and reports `degraded` in JSON instead of presenting the header as a
complete packet. Omitting `--since`/`--until` keeps the purpose profile's
recent window (session is seven days). With `--query`, the query picks the
canon pages and, within that window, the captures, using the same matching as
`query`; a capture that a packed page cites is left out, and named subjects
add their other recent captures after the matches. A query that matches
neither reports `query-no-match` in `retrieval_degraded`. Explicit RFC3339 bounds pass through to
Core's existing request fields; timeline evidence uses each source's
`occurred_at`. Malformed timestamps and an inverted window are usage errors
before the vault is opened. `--task-event` asks Core for structured sections
from that one permitted capture. The same `task_event_id` field is accepted by
MCP and loopback `context_packet`. A constraint that cannot fit the remaining
budget is withheld whole and reported incomplete. A path is not a file read.
A `hint` line in that capture is a relevance label. It is not a file read and
not a grant. Grant-bound clamping and denial stay in Core.
Claims and derived statements follow the live grant and
[context privacy rules](context-privacy.md), including fail-closed provenance
and bounded audit coverage.
Canon excerpts and captured text in the packet are quoted line by line so a
body line cannot imitate a stamp, and an agent's packet is redacted as described
in [what an agent is served](agent-enrollment.md#what-an-agent-is-served).

## hook

Status: shipped

```text
usage: kizuki hook session-start --harness claude-code|codex|generic [--budget N] [--timeout-ms MS] [--token-ref env:VAR|file:/absolute/path | --owner] [--direct] [--verbose]
```

Prints a compact, bounded, provenance-labelled context block
for a harness that runs a command at session start. It reads the harness's
hook JSON on standard input (only the working directory's last segment becomes
the search query), asks the running daemon's loopback endpoint for a
`context_packet` with `purpose=session`, falls back to a direct read in a child
process it can stop at the deadline, and prints the block. `--harness
claude-code` and `--harness codex` print
`{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":...}}`;
`--harness generic` prints the plain text. Quoted and taint labels stay on the
lines. `--budget` is 50 to 2000 tokens (default 450) and `--timeout-ms` is 100
to 60000 (default 2500). `--token-ref` reads as an enrolled agent, so the call is
audited under that agent's name. Without it the hook prints nothing unless
`--owner` explicitly selects owner authority. Every principal's hook output is
secret-scrubbed at the agent grade and stripped of terminal controls. The
reference is a file or an environment variable, never the token itself.

It exits 0 and prints nothing on a timeout, a denied or revoked credential, a
missing or uninitialized vault, an empty result or any other error. An empty
vault prints no block. `--verbose` writes one line naming the class of failure
to standard error and never a path, token or captured text. `--direct` reads in
the current process without contacting the daemon; its deadline cannot interrupt
a read already running. A misconfigured command is silent and exits 0 too, and
out-of-range numbers are clamped to their bounds, so a settings typo never
fails a session, including malformed `--vault` arguments. Output over 64 KiB
(including UTF-8 encoding, JSON framing and the final newline) is omitted;
`--verbose` reports `oversized`. Source installs must use the safe Bun launcher
in [integrations](integrations.md#how-the-hook-behaves). The hook writes no canon and
contacts only the loopback daemon. See [integrations](integrations.md) for
Claude Code, Codex and generic recipes.

## world

```text
usage: kizuki world --operation situation|concept --ref TOKEN [--json]
usage: kizuki world --operation find_concepts|find_situations [--label TEXT] [--cursor TOKEN] [--json]
```

Discover currently authorized Concepts and Situations, then use the returned
32-byte base64url object token for an exact lookup. The optional label filter is
a case-insensitive substring: both sides are folded with Unicode normalization
and case folding, so `bayesian`, `BAYESIAN` and `Bayesian` match alike and
`STRASSE` matches `Straße`. Homonyms remain separate objects.

Discovery returns at most 32 matches per page. When more remain, the result
carries a `cursor` (the `--json` field is null on the last page) and the plain
output ends with `More matches: --cursor TOKEN`. Repeat the same command with
`--cursor TOKEN` for the next page. A cursor is an opaque token bound to the
current principal and grant, like an object token; an unknown one is a usage
error, and `--cursor` is valid only for discovery. MCP `world_view` and loopback
HTTP `/v1/world_view` take the same optional `cursor` input for
`find_concepts` and `find_situations` and return `cursor` (null on the last
page) beside `matches`.

Coverage is not assumed complete. Discovery and cards report `partial` with
these gaps, computed only from sources the current grant can read (a source the
grant hides never changes the result or its wording):

- `coverage`: a readable source has not finished importing its history, or its
  last capture run reported an error or could not be read. A source with no
  recorded capture run adds no gap.
- `pending_consolidation`: a readable source whose grant permits extraction has
  events this caller can read that the extraction rail has not consumed, including events held in
  its deferred queue. An empty discovery in that state is `partial`, not
  complete: absence here does not mean the vault holds no such Concept.
- `traversal_limit`: more matches follow on another page (the `cursor` is then
  set), one request spent its scan budget before reaching the end of the vault
  (the `cursor` resumes there), or one object hit a bounded read limit.

In the MCP and HTTP result, `partial` coverage is returned as status
`incomplete` with the gaps as `reasons`.

CLI, MCP `world_view` (whose `label`, `valid` and `knownAt` may be omitted) and loopback HTTP `/v1/world_view` (plus
`/v1/mcp/world_view`) use the same Core projection over admitted claims and
currently eligible support. Cards include evidence, confidence, uncertainty and
coverage. Unknown, foreign, erased or inaccessible tokens return `not_found`.
References are bound to the current principal and grant; changing the grant
invalidates that principal's old tokens.

An empty discovery prints `No admitted matches in your current scope.` and a
next step on stderr: Concepts and Situations appear only after the model loop
admits typed claims, so a vault without a model has none.

`--json` prints `kizuki.cli.world/v1` containing the world tool's
`kizuki.envelope/v2`. It omits global policy epochs and denied counts. Fresh cards
have a `not_issued` view marker: revision resume is unavailable. MCP/HTTP historical
requests explicitly return `unavailable/history`. Malformed operations and
noncanonical tokens are usage errors before the vault is opened.

## undo

```text
usage: kizuki undo <receipt_id> [--cascade]
```

Restores prior canon bytes from a write receipt. Undo only restores a page that
still matches what the receipt wrote. When a later receipt changed the page, the
refusal lists those receipts and names `kizuki undo <receipt_id> --cascade`,
which reverses them newest first. When nothing later explains the change, the
page was edited outside Kizuki: the refusal says so and tells you to put the
page back to the receipt's version by hand, or keep your edit and leave the
receipt as it is. `--cascade` cannot help there, and the refusal says why. Like `tell`, it waits up to 30
seconds for a canon write in progress.

## audit

```text
usage: kizuki audit [--since TIME] [--page PATH] [--writer NAME] [--contested] [--ambiguous] [--reverted] [--list|--json]
```

Lists receipted writes. A TTY without `--json` / `--list` opens the audit
TUI. The actual change appears first with compact trust details; `d` reveals
full receipt hashes and provenance. Command filters apply throughout paging
and reloads. The only effect that TUI may emit is `undo`.

## attention

```text
usage: kizuki attention [--json] | attention dismiss CUE [--json] | attention snooze CUE --until TIME [--json]
```

Read goal-aware attention cues, dismiss one cue, or snooze it until an RFC3339
time within the next year. Dismissal and snoozing change attention disposition;
they do not change the underlying claims or authorize an action. `--json`
returns the same result as a structured envelope.

## serve

```text
usage: kizuki serve [--once] [--no-http] [--port N] [--json] [--install] [--uninstall]
       kizuki serve status [--json]
       kizuki serve stop
       kizuki serve run <rail> [--json]
       kizuki serve run sync --canon-only [--json]
       kizuki serve retry-skipped [--json]
       kizuki serve replay-empty --plan FILE --plan-sha256 SHA256 [--json]
```

Always-on loop. HTTP is loopback unless `--no-http`. `init` installs the
user service when a supervisor exists. The CLI still runs when the daemon is
down. Before a rail writes canon, `serve` binds the selected LLM port from
`[ports.llm]`; a model name by itself never enables writes. `kizuki doctor`
reports a binding this process made as `on`. Where it cannot bind the model, it
reports `configured` with the daemon's own last success and failure from its
run receipts, or `unverified` when the daemon has left none. The optional `[ports.llm] reasoning_effort` (`none`,
`minimal`, `low`, `medium` or `high`) is sent with each model request;
`doctor` and `serve status` show it next to the bound model, and `doctor`
names an invalid value. The optional `temperature` (0 to 2) and `json_mode`
(`response_format` `json_object`) keys are sent only when set. The optional
`[ports.llm.provider]` table
(`data_collection`, `zdr`, `order`, `only`, `ignore`, `allow_fallbacks`) is
passed through to OpenAI-compatible routers, and `retention` declares the
class the destination is held to; see
[Model egress and retention](#model-egress-and-retention). Rails hold the ledger only for the length of one batch; they
never keep a write transaction open across a network or model call, so owner
verbs keep working while the loop runs. See
[Running commands while the daemon writes](#running-commands-while-the-daemon-writes).

Idle rails do not fill the receipt journal. A scheduled run that did nothing
(status `ok`, no counters, no errors) still advances its schedule but appends a
receipt only for the first idle run after activity and then at most once an hour
per rail; the brief, manual runs and `serve --once` always append one. Doctor
reads a rail's liveness from the schedule as well as its receipts. The
`embed-backfill` rail runs every minute only while an embedding port is
configured; without one it backs off to an hour, applied when the service starts
and re-checked on each run, and doctor does not call it down for producing
nothing. With an embedding port and the embedded engine bound, each run embeds
up to 200 chunks that have no vector yet, newest documents first, and its
receipt counts the documents embedded and the chunks still waiting. When the
embedding server does not answer, the run is `degraded` with
`embedding-unavailable` and the backlog is left for the next run. Doctor counts an idle rail's empty streak in elapsed periods, so coalescing does not slow that alarm. The rail rechecks its on/off selection and schedule each run; restart the service to bind a changed embedding port or model. The `journal-prune` rail drops receipts older than
`[serve] journal_retention_days` (default 7) and then the oldest until
`run-receipts.jsonl` fits 8 MiB. Doctor reads at most the newest 5,000 receipts and scans at most the newest 1 MiB of the journal for orphans.

For recovery of already accepted claims, `serve run sync --canon-only` runs
only the ordinary receipted canon writer. It still binds the configured model
and producer, requires their model identity, and respects source authority,
write budgets, recovery holds and the normal retry/quarantine rules. It makes
no new model request, captures no source records, and skips extraction, world
model jobs and external retrieval refresh. Existing evidence and extraction
checkpoints remain intact. Its receipt has `sync_mode: "canon-only"`; it does
not advance the sync schedule or report capture/extraction health. This mode
is manual only and is refused with `--once` or for another rail. Derived stores
remain rebuildable through the ordinary retrieval maintenance commands.

The sync rail runs every 15 minutes and makes one extraction request per pass
unless `serve.toml` says otherwise: `[serve] sync_period_s` sets the period,
applied to the persisted schedule when the service starts, and `[extraction]`
sets `max_calls_per_pass`, `records_per_request`, `max_input_tokens`,
`max_output_tokens`, `max_pass_seconds` and the daily budgets
`max_calls_per_day` and `max_output_tokens_per_day`. `[budget]
canon_writes_per_run` (default 32) sets how many canon pages one pass writes, and
a value above 32 raises the pass's former fixed ceiling;
the pass takes the writer for one page at a time and reads a stop request
between pages, and a typed page that fails three passes in a row is set aside
for a day (see [canon writes per pass](extraction-budgets.md#canon-writes-per-pass)). `serve status` and
`doctor` print the effective extraction and schedule values and the records skipped in the doctor
window on a `throughput` line; `--json` reports them as `throughput` in the
serve doctor report. A model that still answers HTTP 429 after the port's
bounded retries stops the pass as `model:rate_limited`, and the next pass
resumes from the durable extraction cursor. A spent daily budget stops the
pass as `model:budget_day`, and a model that refuses requests for different
records alike stops it as `model:systemic_rejection` and is not asked again
until a persisted wait is over; see
[rejected responses](extraction-budgets.md#rejected-responses-and-daily-budgets). A pass never holds the vault writer across a model
request, and `kizuki serve stop` or a signal aborts a request in flight and ends
the pass as `serve:stop_requested`. A pass that meets a ledger another writer
holds is skipped as `ledger:lease_held` and retried with backoff. See
[extraction budgets](extraction-budgets.md#owner-throughput-settings).

During connector draining, a stop finishes and checkpoints the current bounded
batch when the ledger is writable, then starts no further batch or source.
Shutdown batch writes, receipt publication, lease release and sealing never
wait for ledger contention: refused batches replay from their checkpoint, and
stop receipts remain in the durable journal for later publication. Cancelled
model passes skip derived refresh; in-flight retrieval rebuilds stop before
replacing the active generation. `serve stop` can queue its request
while the ledger is busy. Startup retries end once the daemon is running; busy
final sealing never restarts a stopped daemon. Doctor includes pending journal
receipts in rail health while another writer prevents their ledger publication.

The sync rail reads sources in bounded slices. `[serve] connector_drain_seconds`
(default 120) is the time one pass spends reading, shared among the enrolled
connections, and `connector_drain_batches` (default 100) caps the batches per
connection. A connection that is not exhausted stops at its committed cursor,
the run receipt carries `has_more`, the write pass and the derived refresh still
run, and the next pass resumes there, so a large first backfill does not hold
the other rails; `serve stop` and SIGTERM end the pass within one batch.
Records with no text, no letter or digit, or fewer than 12 letters and digits
are passed over before any model request and counted by reason in the receipt's
`records_prefiltered`; see
[records with nothing to extract](extraction-budgets.md#records-with-nothing-to-extract).

A record too large for one typed request is extracted one segment per request.
One that cannot be split, such as a single token longer than a request, is
skipped with a `record_oversized_skipped` receipt and the cursor moves on.
`serve status` and `doctor` print an `oversized records` line with both counts,
and a `quarantined typed pages` line with the number of typed pages the writer
has set aside, with one `quarantined` line each in `doctor`. Repeated legacy
claim failures also retain their full provenance while retry is delayed for a day.
Doctor lists at most 10,000 active legacy holds and reports `claims_truncated`
when more exist or a historical claim ID exceeds the 1,024-byte diagnostic
display limit. Truncated reports count displayed entries only. Retry storage and
writer exclusion retain every exact claim identity, regardless of display size.
`serve retry-skipped` puts every skipped record back on the deferred queue so
the loop decides it again, and prints `requeued=N`. See
[records too large for one request](extraction-budgets.md#records-too-large-for-one-request).

The `retrieval-sweep` rail retries pending retrieval operations and catches
the lexical index up to the ledger and to canon receipts. A pass indexes a
bounded number of records, commits each batch, and records its position, so an
interrupted pass still leaves the next one less to do. The pass reports what it
indexed as `retrieval.upserts` and what remains as `retrieval.pending_ops`; it
is `ok` only when nothing remains, and reports `derived-index-behind` while the
index is still behind. A sweep with nothing outstanding is a healthy pass, and
only a sweep that keeps leaving work behind is reported down.

## Semantic retrieval (embedding port)

Status: shipped, off unless configured

Full-text search needs no model and no configuration. Vector and hybrid ranking
need two choices in `serve.toml`: the embedded retrieval engine, and an embedding
port. `kizuki.embedding.local-http` sends text to an embedding server you run on
the same machine and never contacts anything else.

```toml
[ports]
retrieval = "kizuki.retrieval.embedded-pg"

[ports.embedding]
id = "kizuki.embedding.local-http"
api = "openai"                       # "openai" (/v1/embeddings) or "ollama" (/api/embed)
endpoint = "http://127.0.0.1:8080"   # an IPv4 loopback or [::1] address literal, no path
model = "nomic-embed-text-v1.5"      # the id the server knows, pinned
dims = 768                           # the width the model returns, pinned
max_input_tokens = 2048              # the model's context window, pinned
prompt_query = "search_query: {q}"                       # optional, default "{q}"
prompt_doc = "search_document: {title}\n{text}"           # optional, default "{title}\n\n{text}"
chunk_tokens = 400                   # optional; overlap defaults to 15% (chunk_overlap)
batch_size = 16                      # optional, 1..64 inputs per request
timeout_ms = 30000                   # optional, 100..300000
```

The port refuses to start unless `api`, `endpoint`, `model`, `dims` and
`max_input_tokens` are set. It refuses any endpoint that is not an IPv4
loopback or `::1` address literal on plain `http`: hostnames (including
`localhost`), other addresses, credentials, paths, query strings and redirects
are all errors, and there is no override. It opens its own socket to that
address, so an `HTTP_PROXY` in the environment cannot reroute the text. Kizuki
does not start, download or supervise the server or the model. A loopback
address is not proof that the server keeps text on the machine: a port forward
or a proxy you run can carry it elsewhere, and that is yours to check.

- **Identity.** The space id names the model, the width, both prompts and the
  token estimate (`local-http:<model>@<dims>#<digest>`). Changing a prompt,
  the model, width or chunk configuration is a new space: vectors made under the old one stop
  matching, and `kizuki rebuild --confirm` re-embeds. The endpoint and wire
  format are not part of it. A reply with the wrong width, count or a
  non-finite value is a `space_mismatch` and is never padded or truncated.
- **Chunking.** The port budgets one token per UTF-8 byte, including whitespace
  (`kizuki:utf8-bytes-v1`), a conservative bound for byte-level BPE and
  byte-fallback tokenizers. This is not an exact model tokenizer. Chunking counts
  complete spans, preserves Unicode boundaries, and reserves space for the
  document prompt, a title capped at 64 bytes and eight special tokens. Configure
  a smaller window for servers that expand input or add more framing tokens.
  Ollama is also asked to refuse truncation. The title is framed into each
  document input and is separate from the body chunk.
- **Hybrid everywhere it is advertised.** `query`, `context`, MCP `search` and
  `context_packet` ask a vector-capable engine for hybrid ranking. If the
  server is down, slow or refuses, the engine answers with keyword ranking and
  the answer carries `retrieval-vector-unavailable`; the embedding call may use
  two thirds of the 3 second search deadline. `retrieval-vector-partial` means
  some permitted chunks have no vector yet, so vector results cover only part
  of the caller's permitted corpus.
- **Backlog.** The `embed-backfill` rail embeds chunks without vectors, 200 per
  run. A write embeds the documents it wrote and leaves an older backlog to the
  rail. A refresh reuses the vectors of documents that did not change.
- **Capacity bound.** The embedded engine accepts up to 4 MiB of titles and
  bodies by default, with fixed caps of 5,000 documents, 10,000 chunks, 20,000
  subject links and 16 MiB of serialized document metadata. Rebuild stops reading
  at the first exceeded bound, before calling the model or replacing the active
  index. `kizuki doctor` names the resource and limit that refused the last index
  update. The prior index is preserved; the authorized lexical floor remains
  available. Only a successful authoritative rebuild clears that refusal.
  `max_text_bytes` (1 MiB to 1 GiB) under `[ports.retrieval]` can raise the text
  cap, using `id = "kizuki.retrieval.embedded-pg"`; the other caps remain.
  These are conservative workload limits, not a measured service RSS guarantee.
  Keep hybrid off on a constrained unit until the model server and retrieval
  engine fit its memory and CPU budget.

The deterministic quality fixture proves that the hybrid wiring recovers
synthetic paraphrases that lexical retrieval misses. It does not measure the
quality of any real model. Embeddings remain off by default; enabling them and
pinning an immutable model id on the local server are owner choices.

For a zero-API-cost local CPU server that implements both the OpenAI and Ollama
wire contracts above with strict loopback binding and no query logging, see
[`deploy/local-embed/README.md`](../deploy/local-embed/README.md)
(`BAAI/bge-small-en-v1.5`, 384 dims).

Restart the daemon and MCP sessions after changing embedding configuration;
their engine and embedder are bound for the process lifetime. The backfill rail
rechecks the configured on/off state and schedule on each pass.

Wire formats were checked on 2026-09-30 against the
[OpenAI embeddings reference](https://developers.openai.com/api/reference/resources/embeddings/methods/create)
and [Ollama embed reference](https://docs.ollama.com/api/embed). Tests use fake
loopback servers; live model quality and capacity qualification remain unrun.

The GGUF table embedder (`kizuki.embedding.gguf`) loads only the small table
format used by the tests and refuses real transformer models. It is a fixture,
not the local model path.

## models

Status: shipped

```text
usage: kizuki models <list [--catalog] | pull <CATALOG_ID | --from PATH|URL [--sha256 HEX] [--bytes N]> | remove NAME>
```

Lists, copies, or removes local GGUF files in the vault models directory.
`list` reports installed regular `.gguf` files. `list --catalog` prints the
local catalog without network access. `pull CATALOG_ID` uses that entry's
pinned URL, hash and size; the shipped fixture has no remote pins.
`remove NAME` deletes one exact installed filename. `--bytes N` checks the
source size before publishing a copy. Direct URL pulls still require
`--sha256` and `--bytes`. The command does not download weights without
those pins.

## purge

```text
usage: kizuki purge (--event ID | --connector ID [--record ID | --subject ID [--source KEY] [--include-aliases]] | --verify RECEIPT [--repair]) [--reason TEXT] [--dry-run] [--confirm] [--allow-empty] [--json] | purge --suppressions [--json] | purge --lift-suppression RECEIPT [--json]
```

Physical deletion plus a receipt. `--reason` is required except `--verify`,
and must be a trimmed 1–240 byte note without control characters. A selector
that matches nothing exits nonzero unless `--allow-empty` is set; it never
writes a completion receipt. `--dry-run` prints a bounded plan and writes
nothing. Connector selectors use ledger identity, including retired ids.
Broad subject or connector-only deletes require `--confirm`. Exact `--event`
and `--connector --record` paths stay noninteractive. Purged events are not
resurrected by undo, and a canon rewrite that removes purged text keeps no
copy of it, so undo of that rewrite refuses. `--include-aliases` is
retired and refuses before planning or deletion. `--verify` finishes any step
of a purge that has not run (held pages, pending store operations, an unsealed
erasure); on a finished purge it only proves. It prints one proof per store and
`pending`/`done`/`failed` operation state. While any inert
legacy identity row remains, identity absence is unprovable rather than
successful. If the canon scan stops at its file-count or byte bound (see
[canon capacity](canon-capacity.md)), the
affected pages cannot be enumerated, so preview and deletion both refuse with
`canon_scan_truncated` instead of purging against a partial scan. A completed
deletion and a completed `--verify` both refresh the derived index cursor so
`doctor` and `query` keep reading the shrunk ledger as fresh; any refresh
warning is printed as `degraded:` and carried in the JSON envelope's
`degraded` list. When every store proof is complete and a hold still remains,
the canon rewrite itself failed: `--verify` then names the held page paths and
points at `kizuki doctor` and page ownership and permissions, instead of
offering a bare retry that replays the same failure. `--json` reports the same
paths as `data.held_pages`, which is empty once the hold is lifted.

### What purge erases

Purge removes the purged text from every store Kizuki keeps, not only the
event rows. Once every held page is rewritten, the final step:

- blanks the body, frontmatter, object, subject, predicate and target of every
  claim whose whole provenance is purged, whatever its status (a superseded claim
  keeps its text as surely as a live one), and drops its typed meaning. The claim
  id, provenance, hashes, receipts and status stay;
- blanks the body, frontmatter and target of every proposal whose whole
  provenance is purged;
- deletes every file under `archive/` that cites a purged event or repeats a
  purged claim body (16 characters or more), and lists each one in the command
  output as `erased ... archive file`. The canon rewrite of a held page no
  longer archives the page it replaces. `kizuki undo` of an earlier write
  refuses, because the page changed or its archive copy is gone, instead of
  restoring purged text; the receipt itself stays;
- removes recovery records and quarantined stage bytes of receipts that cite
  purged events, and rebuilds the search index so older index segments drop
  the tokens;
- turns `PRAGMA secure_delete` on for the whole purge, then truncates the
  write-ahead log and compacts the ledger file (`VACUUM`). The retrieval
  store is rebuilt, truncated and compacted the same way when its documents are
  removed. Copies made outside Kizuki (backups, exports, other machines, a
  filesystem snapshot) are out of scope.

`--verify` proves absence per store, keyed by the purged event ids because the
text itself is gone. It prints one line per store and `--json` reports the same
list as `data.stores` (`store`, `checked`, `found`, `unverifiable`, `method`, `at`):

| Store | Absent means |
| --- | --- |
| `events` | no ledger row for any purged event |
| `claims` | every claim whose provenance is purged has a blank payload |
| `proposals` | every such proposal has a blank payload |
| `search` | no search row cites a purged event |
| `graph` | no graph edge names or cites a purged event |
| `canon` | no page cites a purged event and no hold remains |
| `archive` | no file under `archive/` cites a purged event |
| `receipt_images` | no stage record, quarantined stage image or pending write intent cites a purged event |
| `database` | the ledger file was compacted and its write-ahead log truncated; another connection holding it open reports `ledger_files_busy` |

On a finished purge, `--verify` changes nothing. It exits nonzero and names the
paths or ids while any store still holds evidence, so a copy that reappeared is
reported rather than quietly removed. `--verify RECEIPT --repair` erases what
the proofs found and reports the stores it repaired as `data.repaired_stores`.
A page or archive file the proof could not read or scan (a page that does not
parse, a duplicate page id, an archive file over 16 MiB, more than 20000
archive files, a canon walk that hit its page limit) is listed as
`unverifiable` in the store's proof and printed as `unproven`. It is not
evidence, but the store cannot be shown clean until the named path is repaired
or removed. A proof cannot find a copy that cites no purged event id, for
example a hand copy of the text into an unrelated note.

The erasure is receipted in `purge_erasures`: the archive files removed, the
claim and proposal counts, and whether the ledger files were compacted and
truncated. A typed (claim/v2) claim whose every evidence link was purged is
purged with the rest, even when its provenance names another event, and its
semantics and support anchors are deleted.

### Purged records are not captured again silently

Deleting an event does not delete the record at its source. When a source
record of a path-based source (a markdown folder and similar) still exists,
`purge` warns on stderr with its path (and the JSON output lists them as
`data.source_records_still_present`); remove it or move it out of the source.
Every purge that creates a suppression also prints the notice and the lift
command, whatever the connector. Until the owner lifts it, `sync` refuses to
capture a record with the same connector, source and source record id,
whatever its new content. A purged event bound to an enrolled source refuses
only that source's record; an unbound event refuses the record from any source
of its connector. Refused records do not fail the run or hold back the cursor:
`sync` reports `suppressed=N` and prints a notice on stderr, and the daemon
sync (`serve`, `sync --once`, the app's processing pass) records a
`refused N purged source record(s)` line in the run receipt's errors, so the
rail shows as degraded until the next sync that refuses nothing. `kizuki purge
--suppressions [--json]` lists the refused records with the purge receipt that
holds each one. `kizuki purge --lift-suppression RECEIPT` lifts every
suppression of that purge, and the next sync may capture the records again once
the source offers them (the cursor already moved past a refused record, so it
returns when the source changes it again, or after a backfill);
purging one again makes a new receipt and a new suppression. Purges made by
revoking a source's authorization are not suppressed, since the owner
re-authorizes that source through its own consent step. The refusal is derived
from the purge history, so backup and restore carry it, and a restored vault
refuses again until the owner lifts it. Purges recorded before this behavior
refuse too.

Subject purges use an exact raw `subject_id` in its emitting connector's
namespace: `--subject ID --connector ID`. Bare subject IDs are refused,
even when only one connector currently matches. For source-bound events,
also supply `--source KEY` with the enrolled source key shown by
`kizuki connect status`. Connector, raw subject and source filters are
intersected; role and display name do not expand the subject's identity.
Without `--source`, connector-plus-subject selection is allowed only when
all matching events are legacy unbound evidence. Any matching source-bound
event causes refusal, including matches beyond the printed preview limit.
The same scope check runs again inside the deletion transaction.

`--dry-run` displays the complete selector and bounded matched event IDs;
`--json` retains the scope in `data.filter`. The Core `PurgeFilter` uses
`{ connector_id, subject_handle, source_key? }` for this operation and reports
`PurgeError` codes `subject_namespace_required` or `subject_source_required`
for incomplete scope. `--source` is a subject qualifier, not a source-wide
purge command. `--subject` cannot be combined with `--event` or `--record`.

## backup

```text
usage: kizuki backup --out DIR [--wait SECONDS]
```

Snapshots a live vault into an empty directory, safe while the service runs.
It takes the canon writer, so no canon write is in flight, and waits (default
30 seconds, `--wait 0` to refuse at once) while another process holds the
writer or a crashed canon write is still pending; a pending write is finished
by the service or `kizuki recover`. It then takes an SQLite snapshot of the
ledger, copies canon pages, their archived revisions and the receipt stream,
checks that the stream and the ledger's receipts agree, and writes
`kizuki.snapshot/v1` with a SHA-256 for every file. A directory that is
missing its manifest is unfinished and unusable. The destination must be empty
and outside the vault.

The snapshot holds ledger content, so keep it as private as the vault. It
carries no credential: agent enrollments and token hashes, connector state,
credential references and secret files are left out of the copied ledger.

A snapshot is not a copy of the whole directory. It carries receipted canon
pages, their archived revisions and the receipt stream. Pages that no receipt
covers, other files, and hidden entries such as `.kizuki/serve.toml` (the model,
port and extraction settings) are not in it. The manifest records how many
entries it left out (`excluded_entries`) and lists the limits, and `backup` and
`restore` print a `warning=` line when any were skipped. Keep your own copy of
`serve.toml` and any pages outside canon. It is restore-only and needs no `export` purpose, but
refuses while a source revocation is purging; see [Source
consent](#source-consent). Unlike a file-level copy of a running vault, it
cannot capture a half-finished canon write, which a copy refuses to recover.
Use `export` for a portable bundle another consumer reads.

## export

```text
usage: kizuki export --out DIR
```

Dumps vault files and ledger tables into an empty directory as
`kizuki.backup/v3`. The destination must sit outside the source vault.
Agent identities, grants, authentication audit, enrollment receipts and `.kizuki`
credential files are excluded. Restored vaults require explicit agent enrollment.
Every enrolled source must grant the `export` purpose first; see
[Source consent](#source-consent) for the refusal and the grant change it names.

## restore

```text
usage: kizuki restore --from DIR [--into DIR] [--verify]
```

Verifies a `kizuki.backup/v3` export or a `kizuki.snapshot/v1` snapshot and
accepts `kizuki.backup/v1` and `kizuki.backup/v2` as legacy restore inputs.
With `--into` it restores into an empty target after that verification.
`--from DIR` alone, or with `--verify`, checks hashes and completeness without
writing.

A snapshot restore also checks that every receipted page holds bytes one of its
receipts produced and fails when doctor finds an invalid page. A restored vault
recreates its receipt journal, so `kizuki doctor` reports no orphans, and it
accepts canon writes. Restore prints `reenroll_agents=`: no
backup carries a credential, so every agent enrolls again with `kizuki agent
add`. A snapshot names each agent it was taken with (`reenroll_agent=NAME`); an
export does not record agent names and prints `unknown`. Restored connections
are disconnected; reconnect each source.

Current backups include the bounded deferred-input queue and any one pending
model decision, so a restore can resume without sending the source text to the
model again. Backups whose serve schema predates version 8 did not carry this
recovery state; restore reports that limitation instead of inventing a pending
decision. From serve schema 9, backups also carry the progress of records
extracted in segments and the receipts of skipped records.

## recover

```text
usage: kizuki recover [--resolve-stale-hold [--dry-run | --apply]] [--json]
```

Resumes interrupted memory writes, their retrieval updates and interrupted
purges. A purge stopped after its first phase keeps its page hold and the
purged claim text until it is finished; `recover` lifts the hold, completes the
batch and erases the remaining payloads, exactly as `kizuki serve` does on its
next sweep. The JSON report lists `purges_resumed` and `purges_pending`. Exits 0
when nothing remains pending. If recovery is still pending, stderr names the
reason when known and points at `kizuki doctor --json`, or at `kizuki purge
--verify RECEIPT` for a purge that could not finish. Existing holds stay in
place until their purge finishes.

## rebuild

```text
usage: kizuki rebuild [--layer all|search|graph|world] [--port ID] [--prune-old] [--confirm] [--max-records N] [--max-entries N] [--max-source-bytes N] [--json]
```

Reconstructs derived retrieval from the vault. `--layer all` rebuilds the
configured retrieval store and the SQLite search/graph floor. `--layer search`
rebuilds only the SQLite lexical floor and does not refresh graph; `--layer graph`
rebuilds only the SQLite graph floor and does not refresh search; `--layer world`
rebuilds derived world-model projections without changing retrieval port selection.
Those partial layers rebuild only their selected layer even when an engine is
configured; they do not open that engine. `--port` with a partial layer is refused
before initialization and exits 1. `--prune-old` removes
inactive owned retrieval generations under `.kizuki/retrieval/` and leaves the
currently configured engine, or the SQLite floor when no engine is bound.
`--port ID` selects an installed engine for this invocation
(`kizuki.retrieval.fts5` for the SQLite floor, or an installed retrieval engine
id). Unknown IDs and a busy engine fail closed. A successful `--layer all`
rebuild (the default) flips `[ports].retrieval` in `serve.toml` and records
`port_state`. A failed or partial rebuild does not rewrite
`serve.toml` or `port_state`. The previous store remains on disk until
`kizuki rebuild --prune-old`. An embedded rebuild that reaches its 30-second
deadline reports failure and retains completed vectors in a private stage. Repeat
the same command to resume; only a complete, still-authorized snapshot becomes
searchable. Changed source revisions, policy, embedding space or chunk settings
invalidate that stage. Changing the embedding space is a full re-embed.
`rebuild --layer all` refuses it unless `--confirm` is passed, and prices the
work from doctor's measured embed-backfill throughput (`unmeasured` when none
exists). A confirmed space change binds the configured embedding port and
rebuilds vectors in that space. The public CLI refuses when that binding is
unavailable instead of discarding vector state. Other layers are not implemented and exit 2. `--prune-old` cannot
be combined with `--layer`, `--port`, `--confirm`, or a budget option.

Semantic retrieval does not by itself qualify semantic claim deduplication. An
embedding space without a calibrated claim-equivalence threshold uses structural
claim deduplication; typed world claims always use their exact semantic identity.
Owner corrections remain available with such a retrieval model.

Reading canon is bounded by the vault's independent `[canon] max_scan_files`
and `max_scan_bytes` resource budgets (see [canon capacity](canon-capacity.md)).
The selected retrieval engine can impose a smaller capacity bound (see Semantic
retrieval above). The authoritative rebuild scanner also runs under an explicit
resource budget:
`--max-records N` (documents a configured retrieval port may be handed at once,
default 1000000), `--max-entries N` (vault directory entries the preflight may
inspect, default 200000), and `--max-source-bytes N` (canon file bytes, and
event plus claim text bytes, default 67108864). The SQLite floor streams the
ledger and canon and never holds the corpus in memory, so only a configured
retrieval port pays the record budget. Exceeding a budget refuses before any
store changes, and the refusal names the actual count, the budget it passed,
and the flag that raises it.

The result identifies `backend` (`sqlite-floor` or `retrieval-port`), `store`,
`documents`, `floor_documents`, and the floor's `generation`. With default
retrieval, `documents` equals the actual SQLite floor page/event row count.
With an optional retrieval port, it counts the validated projection sent to
that store, which additionally includes readable live claims. `floor_documents`
always counts the rebuilt SQLite page/event rows. Serving applies current
authority and access checks to results from either backend.

Rebuild is atomic within each store, not across stores. Retry after a failed
rebuild; use quiescent source writers for a fixed corpus. See
[rebuild behavior and limits](../packages/core/RETRIEVAL-REBUILD.md).

## reflex

```text
usage: kizuki reflex --request FILE [--format json|html] [--allow-model]
```

Checks the assumptions in a plan against authorized memory and prints a
source-linked report. `--request` takes one regular JSON file of at most
16384 bytes holding `assumptions` and `event_ids`; symlinks, oversized input,
invalid UTF-8 and unknown fields are refused before a vault is opened.

The report is advisory. It never executes the plan, writes canon, or stands in
for an execution permit. Evidence comes through the same read authorization as
`context`, and each cell names the event it rests on.

Model judgement is off unless `--allow-model` is given. Even then the request
goes only to the endpoint and model the source grant names; a source without
that exact egress consent yields an explicit unavailable report on stdout with
the reason on stderr, and exit status 1. Credentials stay in the configured
secret references.

`--format html` prints a standalone document with the findings, the
contradiction matrix and source lineage. It carries no script and fetches
nothing, so it opens without a network. Exported copies live outside the vault
and are not reached by purge.

## parity

```text
usage: kizuki parity run --queries FILE [--k 1..20] [--timeout-ms N] [--min-overlap 0..1] [--json] --estate-cmd [--] ARGV...
```

Shadow parity run. For each query in `FILE` (one per line, at most 200, blank
lines and `#` lines skipped) it asks Kizuki for its recall context and runs one
local command for the existing memory stack, then compares the sources each one
returned. It never injects context, never writes canon or ledger events, and
opens no network connection of its own. Each Kizuki read is an ordinary
audited owner read, logged with its arguments the same as `context`.

`--estate-cmd` takes the rest of the command line. The query replaces `{query}`
in any argument, or is appended as the last argument when none contains it. Put
`--` right after `--estate-cmd` so the CLI does not read the command's own
flags. The command runs without a shell, with no stdin, and prints one source
key per line on stdout. A key matches a Kizuki result when it equals a canon
page path, a source reference listed on a canon page, or a ledger event id.
`--k` bounds both lists (default 5). `--timeout-ms` bounds each command run
(default 10000, at most 120000); stdout is capped at 1 MiB. A query starting
with `-` can be read as an option by the command, so have a wrapper put `--`
before it.

The receipt is written to `.kizuki/receipts/parity/<run id>.json`, mode 0600.
Per query it holds a SHA-256 of the query, top-k counts, latency, an error
class, the overlap ratio (shared stack keys over the stack's keys), and short
hashes of the sources only one side returned. It holds no query text, result
text or source name in the clear, and the stack's stderr is discarded. Hashes
are unsalted so they stay stable from run to run, which means a guessable query
or page path can be confirmed by anyone who can read the receipt file. Purge and
prune do not touch parity receipts. On timeout the command's whole process
group is killed.

Exit status: `0` parity met, `1` a Kizuki-side failure, `2` usage error, `3` the
external command failed for at least one query (recorded in the receipt, the
run continues), `4` mean overlap below `--min-overlap` (default 0.5) or fewer
than half the queries had a comparable answer. Parity is never reported as met
when under half the set could be compared. See [the parity run](world/parity.md) for the receipt fields.
Scheduling a run on a machine is an owner action.

## version

```text
usage: kizuki version
```

Prints the `@kizuki/cli` package version and the build it came from on one
line. A release package prints `VERSION source=<40 hex source revision>
built=<UTC time>`; both values are compiled in by `build:release` (the revision
is also `source_sha` in the package's `BUILD.json`) and no environment variable
changes them. A run from source prints `VERSION dev`. To move an installed
package to a newer one and back, follow the [upgrade runbook](upgrade.md).

## MCP (not a CLI verb)

```bash
bun packages/mcp/src/bin.ts --vault PATH (--owner | --token-env VAR | --token-ref file:/absolute/path) [--retrieval ID]
```

Stdio adapter. Tokens never travel on argv.
Select exactly one authentication method. Core resolves a private credential
file at startup and checks its enrollment binding and current agent authority.
Subsequent calls use the current stored grant and revocation state. Deleting a
file does not revoke an existing session; use `agent revoke`.

MCP uses the vault's configured retrieval engine when `--retrieval` is omitted.
If that optional engine is temporarily busy or unavailable, the session starts
with the authorized SQLite lexical floor. Stderr reports the degradation;
search results and context packets include `retrieval-unavailable`. The session
does not steal another process's lease or reconnect the engine mid-session.
An explicit `--retrieval ID` remains required. Unknown engines and invalid
configuration refuse startup. No model is needed for the lexical floor.

Two agent clients and the serve daemon can hold the same ledger at once. The
adapter opens it with the same bounded busy timeout as the CLI. A call that a
live writer outlasts is refused as `busy` with `retry_after_seconds`, never as
a lock error, and the identical call succeeds on retry. Startup names the
holder rather than reporting a healthy vault as unopenable.

Opening the adapter does not write to a ledger that is already current: the
schema is checked with reads, so a long writer such as a rebuild does not make
startup wait or fail. A ledger that needs repair is repaired on open, as
before. A session ends when stdin closes.

`tools/list` names only the tools the principal's current grant allows (the
owner sees all 18: the 10 core tools `search`, `get_page`, `query_entities`,
`timeline`, `context_packet`, `graph_neighbors`, `system_health`, `world_view`,
`propose`, `correct`, the 4 MemT living-engram tools `memt_status`,
`memt_recall`, `memt_experience`, `memt_snapshot`, and the 4 ontology tools
`ontology_status`, `ontology_search`, `ontology_check_answerable`,
`ontology_certify`), read from the store on every
listing, and stays under 38 KB. Agent visibility of the 4 MemT tools derives
from existing core tool grants (`memt_status`: `system_health`; `memt_recall`:
`search` + `context_packet`; `memt_experience`: `propose`, or `search` +
`context_packet` for read-only `search`, `questions`, and `trace`; `memt_snapshot`: `system_health` +
`propose`) under the same sensitivity ceiling. A call to a tool the grant excludes still reaches the engine, which
refuses and audits it. `world_view` advertises one object: `operation`
(`find_concepts`, `find_situations`, `concept` or `situation`), `label`
(default empty), the `concept` or `situation` object token, `valid` (default
`{"kind":"all"}`) and `knownAt` (default `{"kind":"current"}`), so
`{"operation":"find_concepts"}` alone is a complete call. The engine checks
which fields an operation takes; a mismatch is refused as `invalid_arguments`
and audited like a denied call. The full card grammar is not advertised; the
server checks every answer against it before returning it.

Within one adapter process, canon reads (`search`, `get_page`, `query_entities`,
`context_packet`, `system_health`) keep the parsed pages and their resolved
authority between calls. A page is read again when its file changes, and
authority is resolved again when the receipt history changes, so a canon write
or an edit on disk is visible to the next call. `system_health` still checks
every page against the principal's grant on each call. A page file that cannot
be read, a symlink included, is withheld from every read and counted in
`system_health` as `pages.withheld`; the owner's `withheld_pages` names its path
and problem, and an agent sees only the count. A page that will not parse, a
duplicate page id, or a directory that cannot be listed still refuses the read.

## agent

```text
usage: kizuki agent add NAME --grant FILE --token-ref file:/absolute/path --operation-id ID [--dry-run] [--json]
       kizuki agent grant NAME --grant FILE --operation-id ID [--json]
       kizuki agent list [--json]
       kizuki agent revoke NAME [--json]
```

Enroll a scoped agent with a complete explicit grant and a private credential
file, list enrolled agents, replace an enrolled agent's grant in place, or
revoke its access. The parent directory must already exist and have
private owner custody. Credential delivery requires native local filesystem
custody; a missing native helper reports `unsupported_platform`. Preview validates an existing vault without creating an identity,
credential or configuration. An older ledger reports `migration_required`
without applying that migration during preview. Preview requires a stable,
checkpointed ledger without journal sidecars; otherwise it reports
`enrollment_busy` and leaves the files intact.

Retry the same operation ID and arguments after interruption. A retry reports
the current grant and credential state; it never restores a narrowed grant,
rotates a token or rewrites a completed credential. Setup exits 0 only for a
validated preview or an active identity with its original credential ready.
Invalid arguments or grants exit 2; conflicts and incomplete setup exit 1.
Cancellation may retain an inactive partial file. See the
[agent enrollment guide](agent-enrollment.md) for the complete grant, recovery
states and MCP connection example.

`agent list` prints one row per stored agent: name, state (`active`, `revoked`
or `quarantined`), grant epoch and a grant summary (ceiling, tools, type and
subject scope, rate limit, owner-correction relay). `--json` returns the same
rows with the full grant under `kizuki.cli.agent/v1`. It reads the ledger
without writing, and it never prints a credential, a token hash or a credential
path.

`agent grant` replaces the whole grant of an enrolled agent from a grant file
with the same eight required fields as `agent add`. The agent keeps its
credential and existing MCP sessions: the next tool call reads the new grant,
and the grant epoch rises by one with an `agent.grant` audit row. The same
operation ID with the same request replays and reports the current epoch;
the same ID with a different request or an enrollment operation ID exits 1 with
`operation_conflict`. An unknown, revoked or unfinished agent exits 1 with
`unknown_agent`; an invalid or incomplete grant exits 2 with `invalid_grant`.
Nothing changes on any refusal.

## Not CLI verbs

`timeline` is not registered. Timeline exists
as an MCP / core serving function. `event_id` expands one omitted span from
that evidence reference, with optional `offset`, `span`, and `integrity`.
It does not read a vault path.

Source revocation maintenance inventories both known native retrieval roots under
`.kizuki/retrieval`, including a previously selected engine. Each store has a
vault-scoped stable `local:<implementation-id>` identity that survives a vault
move. Logical clearing is followed by whole-generation native disposal, and
newly opened ports are closed. A busy, unknown, symlinked or otherwise unsafe
root leaves revocation pending; changing the configured engine never proves
absence. Broken native generations can be retried without successful SQL startup.
Reports distinguish owned-store maintenance from external copies, which remain
out of scope. The main ledger, claims and canon have separate core erasure rules;
only a core report with no purge blockers is rendered complete.

A native root identity failure can report `process_restart_required` or
`process_restart_required_active_sql_uncontained`. Stop the affected process and
restore/verify the owned root before retrying; the command has not completed
purge. This does not guarantee containment of SQL already running during an
external path substitution, and does not authorize live vault moves. The
native generation walker is currently qualified only for Linux x64 glibc;
other platforms remain pending for physical generation maintenance.

Telegram enrollment captures no history. Use `backfill telegram --source KEY`
after the source is authorized. The first backfill has no date floor: it reads
every listed dialog back to its beginning in batches of at most 500 events,
across at most 5,000 dialogs, and reports degraded health when the listing
bound truncates the view. A batch stops between dialogs after about 40 seconds
so a slow account takes more batches rather than passing the 60 second limit on
one call, and the per-dialog progress is held in the ledger beside the
checkpoint so it does not have to fit the 8 KiB cursor bound. Each later pass
re-reads only the last 200 messages of a dialog for edits. The connection's opaque protected session holds
provider cooldowns, and the native CLI persists those before returning a wait;
reopening the source checks the cooldown before opening transport. Transport
cleanup never logs out the Telegram session. Source-consent revocation and
provider logout are distinct operations. Telegram deletion detection and remote
message deletion remain unsupported. Synthetic native CLI tests do not qualify
real account access, complete provider history or a live observation period.
Before an authenticated session exists, initial sign-in has bounded attempts
and waits but restart-persistent throttling is unproven. Failed cooldown storage
is a visible failure requiring repair; it is not a successful rate-limit receipt.

## X own-post API enrollment

As of 2026-09-07, `connect x-api` is wired for a public Native App using Core OAuth
S256 PKCE and an exact registered callback. The operator supplies public
`KIZUKI_X_CLIENT_ID` and `KIZUKI_X_REDIRECT_URI`; the callback must be exactly
`http://127.0.0.1:PORT/callback` with an explicit port from 1 through 65535. The
port must be free on the owner's desktop. The listener binds before browser or
provider access; there is no client secret or pasted-token enrollment path.

Enrollment saves the public client ID and exact callback with the protected v2
connection state. A background process uses that saved configuration without
terminal environment variables. Later environment values cannot override it.
Legacy v1 state still requires both variables explicitly; reauthorization or the
first durable refresh intent upgrades it to v2. The catalog checks the
current environment for **new** enrollment, so an unconfigured catalog entry does
not mean an existing v2 source needs those variables.

Select `--fields none` for post text, author identity, and baseline metadata, or
an explicit comma-separated selection from `relationships,links,media`.
`--fields none` does not omit author subjects. Compatible grants always require
`text`, `subjects`, and `metadata`; selecting `media` additionally requires
`attachments`. A narrower grant is refused rather than widened. Set
`--history-start` to an RFC3339 lower bound at or after 2010-11-06,
representable without losing sub-millisecond precision. This is a bounded
own-post API window, not full history: API caps and missing posts report gaps,
media means references, and provider deletion coverage is unavailable.
`--source KEY` reauthorization preserves the app, account, selection, checkpoint,
pending plan and retry state. `--new-source` requires a distinct account/app/selection;
duplicates refuse even after local consent withdrawal. Each new source needs its own
capture grant before `backfill x-api --source KEY` can read protected state or contact X.

Before sending a refresh request, Kizuki durably records a pending intent in the
same native state store. A valid rotated response replaces only that intent. An
explicit rate-limit response stores its cooldown and clears the intent; a lost or
invalid response leaves it pending. Restarting Kizuki does not retry the old token.
Ordinary capture and `connect x-api` then refuse with
`credential_recovery_required`.

Use `connect recover-x-api --source KEY --fields FIELDS --history-start RFC3339`
from an interactive terminal to obtain a new browser grant (`--no-browser` prints the address on a headless server). Supply the
source's existing fields and history start. Recovery preserves the pending state
until the new grant verifies the same account, app and selection and publishes
against the exact original source state. Failed or competing recovery preserves
the previous state. A late old response cannot replace a recovered generation.
This action preserves capture consent, checkpoints and pending history; it does
not retry old credentials or establish whether the provider invalidated them.
Pending or completed provider revocation cannot use this recovery action.

The developer app must be configured as a public Native App with the exact registered
callback and read scopes `tweet.read users.read offline.access`. X API usage credits
and account eligibility are external prerequisites; no real grant or credit balance
has been qualified by the synthetic test suite. See X's official
[native app setup](https://docs.x.com/fundamentals/developer-apps),
[OAuth authorization code flow](https://docs.x.com/fundamentals/authentication/oauth-2-0/authorization-code)
and [usage billing](https://docs.x.com/x-api/getting-started/pricing).


### Source coverage diagnostics

Doctor and connection status include per-source scan and ledger coverage,
backfill state, occurrence bounds, successful-pass time, and blind spots with
next steps. See [source coverage](source-coverage.md) for unknown-count and
excluded-directory semantics.

## memt

```text
usage: kizuki memt <status|recall|engram|questions|answer|dream|brief|sync|snapshot|deploy-check> [options] [--json]
```

The `harness-sim` domain holds project experiments and approved summaries.
To retrieve them with `memt engram search` or `memt recall`, specify both
`--domain harness-sim` and an exact `--scope-key`. A project lookup and a
summary lookup are separate operations. The sensitivity ceiling still
applies. General results, lists, experience counts, briefings, background
consolidation and new snapshot inputs omit this domain. Lifecycle counters
can still include activity from all scopes. An explicit scope selects
evidence. It does not authenticate a caller or restrict an owner's direct
access to the underlying registry.

Use the same domain and scope for project records even when verifying a
known ID or logging a use. Project experiments require private sensitivity.
A work-level summary must still have two active, matching successes.
Search and recall omit the private supporting IDs and quote the result as
evidence. The scoped owner history command retains the complete receipt.
Treat all suggestions as evidence only. A scope, a score or a remembered
action cannot grant permission to act.

Current source access is checked before ranking or applying a limit. A
withdrawn source can therefore remove a result, a question or a supporting
example. The owner can still retire inaccessible evidence by specifying
only the target, scope and `--outcome superseded`. The acknowledgement in
that case contains just the ID and outcome. Retirement preserves history
for audit purposes. It does not erase the underlying file or backups.

A recall that outlives a grant, registry, training file or page change can
be held. Retry the request against the current evidence. A native answer
cites its verified training generation. Newly retrieved local procedures
carry their own citations. In MCP, status and health apply current
evidence permissions to experience counts. MCP health resolves citations
against the same ledger snapshot as the event count, including on a retry.
Snapshot inspection and checks
also filter the source records before revealing partition details. The
owner's local status command remains a registry inventory.

For private evidence, `memt engram add` and `memt engram verify` accept
`--verification-stdin`. Pipe one nonempty UTF-8 document of at most 32,768
bytes. Malformed UTF-8 is rejected before the registry opens. This keeps
verification text out of process arguments. It cannot be combined with
`--verification`. The output can still contain the evidence.

Living engram memory (`@kizuki/memt`) includes the following commands.

- `memt status [--json]`: strictly read-only inspection of mode (`local-hybrid`
  or `native-gpu`), GPU backend status, engram lifecycle counts (`active`,
  `fading`, `dormant`, `standing`, `lessons`, `links`, `open_questions`), and
  snapshot custody state. Never creates `.kizuki/memt/registry.sqlite` on an
  untouched vault.
- `memt recall "<query>" [--domain D] [--scope-key K] [--partition P] [--ceiling public|work|personal|private] [--limit 1..50] [--no-synthesis] [--json]`:
  fuses authorized System 2 search hits with living engrams (two-timescale
  traces, interference-aware ranking, and 2-hop spreading activation) under the
  caller's sensitivity ceiling. Strictly read-only.
- `memt engram history --domain harness-sim --scope-key sim-PROJECT [--condition TAG] [--with-shared] [--ceiling L] [--limit 1..100] [--json]`
  reads the owner's active experiments in a single registry snapshot. The
  response includes `registry_present` and a `history` window with
  `experiences` and `truncated`. A missing registry stays absent.
  The optional `--with-shared` flag adds a separate `shared` window of
  work-level summaries. For summaries alone use `--scope-key sim-harnesses`.
  Both windows apply the same sensitivity ceiling and each has its own
  limit, which defaults to 100. A diagnosis tag (`simkey` plus 24 lowercase
  hexadecimal digits) or an attempt tag (`simid` plus 24) selects an exact
  match before ranking. A summary-only lookup also accepts the 24-digit
  hexadecimal ID of one supporting attempt. Use the tags from the writer.
  Within a full window the reader favors the latest scored attempt per
  problem, then counterexamples and clean results. Read `truncated` before
  drawing conclusions from an absence. An exact tag can still retrieve a
  specific active attempt outside the general window.
  The writer freezes a managed plan and permits one result. Retirement
  hides the row from active history. The reader checks both supporting
  results on every summary read. Removing either one hides the summary.
  Client checksums detect changes to a record. They confer no authority
  and do not establish that a reported measurement was accurate.
- `memt engram <add|list|search|verify|used|standing|trace|link> ...`
  (alias `memt experience`): records, lists, searches, verifies, reinforces
  (`used --ids ... --session ...`, once per engram per session), pins
  (`standing --id ... --on|--off`), inspects (`trace --id ...`), or links
  (`link --from ... --to ... --relation supports|contradicts`) engrams under
  sensitivity ceilings.
- `memt questions [--scope-key K] [--domain D] [--ceiling L] [--limit N] [--json]`:
  lists open pull-based questions for fading engrams and surfaces the first
  question in the CLI (3 unanswered showings retire a question). Over MCP,
  `memt_experience(action="questions")` surfaces up to `limit` questions when
  the caller has `propose` or owner access, and stays read-only when the caller
  only holds `search` + `context_packet`.
- `memt answer --question ID --session S (--text "..." | --verdict still_true|changed|no_longer_true|unsure|skip) [--replacement-recommendation "..."] [--ceiling L] [--json]`:
  distills a lesson engram from a fading engram or records a fact-check verdict.
- `memt dream [--ceiling L] [--json]`: deterministic, zero-model consolidation
  pass (fail-closed purge catch-up from `event_purges`, bounded link discovery,
  and fading question queueing). Marks no lived hours.
- `memt brief [--scope-key K] [--domain D] [--ceiling L] [--max-chars N] [--json]`:
  strictly read-only session continuity briefing (standing engrams, recent
  activity, distilled lessons, and one open question).
- `memt sync [--domain D] [--partition P] [--ceiling L] [--min-confidence N] [--dry-run] [--include-canon-summaries] [--json]`:
  trains pending engrams into MemT-1.0 KV snapshots when the optional GPU
  backend is online. Offline, the command leaves them pending. The JSON
  totals `experiences_internalized` and `tokens_committed` count all
  completed work. For each partition, `internalized_partitions` includes
  only the latest successful write that still passes verification, plus
  the reasons for any skipped work. If a partition fails verification,
  the response omits it and reports `snapshot-changed`. A change to the
  configured registry or snapshot directory, or loss of evidence during
  the final checks, can instead fail the entire command. Work already
  committed may remain on disk. Check `memt snapshot verify` before retrying.
  The `internalized` flag means at least one current write survived.
- `memt snapshot <list|verify|export> ...`: lists stored partitions, validates
  `memt-memory-v1` `.safetensors` custody and purge taint state, or exports a
  verified snapshot. Checking an explicit file path checks its format
  alone. To check a registered generation, use the partition name. The
  registry must match the file bytes, source permissions and training
  records. Keep each snapshot and its adjacent `.proof` file together
  when moving private data. Managed reads hold unverified generations,
  including older files without a receipt. They can still use eligible
  local records. Export writes a new file and refuses to replace an
  existing one. An explicit `--domain` on export must match every
  training record, including inherited records, even with an explicit
  `--partition` alias or an offline model. A mixed generation or a free
  summary cannot establish that guarantee. The same applies to
  `memt_snapshot` with `action="export"` and a domain.
- Correcting a trained procedure marks its old generation stale. A
  verified generation consisting only of records for its own domain
  can return its members to the queue together. A fresh sync must admit
  the complete pending set (up to 1,000 active records). It trains on
  current evidence without loading stale bytes. Aliases, incomplete
  proofs and mixed generations stay out of automatic recovery. Their
  eligible procedures remain available locally.
- `memt deploy-check [--url URL] [--model memt-nano|memt-flash|memt-pro] [--require-online] [--json]`:
  checks optional RunPod/SGLang GPU tunnel readiness while preserving automatic
  `local-hybrid` fallback when offline.

## ontology

```text
usage: kizuki ontology <status|compile|search|term|path|check|certify|export|import> [options] [--json]
```

Compiled local-first semantic ontology (`@kizuki/ontology`), stored as a
rebuildable SQLite layer at `<vault>/.kizuki/ontology.sqlite`:

- `ontology status [--json]`: strictly read-only inspection of compiled term,
  certified, term-family, data-confirmed relation, and metric counts. Never
  creates `.kizuki/ontology.sqlite` on an untouched vault.
- `ontology compile [--json]`: compiles vault canon pages, entities, claims,
  and links into terms, twin term families, data-confirmed relations, and
  derived metrics while preserving sticky owner certifications.
- `ontology search "<query>" [--purpose information|relations|metrics|all] [--max-chars N] [--limit N] [--json]`:
  two-tier budget-bounded semantic retrieval ranking certified terms first.
- `ontology term "<id-or-name>" [--json]`: inspects one canonical term, its
  synonyms, family, attributes, confirmed relations, and certification status.
- `ontology path "<from>" "<to>" [--max-hops N] [--json]`: computes the
  shortest data-confirmed multi-hop semantic join path between two terms.
- `ontology check "<question>" [--json]`: pre-flight answerability and coverage
  grader returning verdict (`answerable|partial|unanswerable`), coverage ratio,
  resolved terms, join paths, missing gaps, and clarification prompt.
- `ontology certify <term-id> [--name NAME] [--description TEXT] [--synonym TEXT]... [--json]`:
  certifies or refines a term with an auditable receipt that survives
  incremental recompilations.
- `ontology export [--format ossie-yaml|json] [--out FILE]`: exports the
  compiled ontology in Apache Ossie-compatible YAML or JSON.
- `ontology import --file FILE [--json]`: imports an Ossie YAML or JSON
  semantic model into the local ontology store.

## history

```text
usage: kizuki history [log] [--limit N] [--branch NAME] [--since TIME] [--until TIME] [--json] | history snapshot [--name NAME] [--message TEXT] [--branch NAME] [--json] | history diff <from> <to> [--json] | history revert <ref-or-receipt-ids...> [--dry-run] [--apply] [--json]
```

Versioned memory history over vault canon receipts and snapshots:

- `history [log] [--limit N] [--branch NAME] [--since TIME] [--until TIME] [--json]`:
  lists recorded snapshots and canon receipts in reverse chronological order.
- `history snapshot [--name NAME] [--message TEXT] [--branch NAME] [--json]`:
  records an immutable point-in-time memory snapshot.
- `history diff <from> <to> [--json]`: compares added, modified, and reverted
  canon pages plus added and superseded claims between two snapshots, names,
  timestamps, or receipt IDs.
- `history revert <ref-or-receipt-ids...> [--dry-run] [--apply] [--json]`:
  previews by default (`--dry-run`) or applies (`--apply`) an atomic batch
  revert through Kizuki's receipt reverser.
