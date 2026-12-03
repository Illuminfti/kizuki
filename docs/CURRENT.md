# Current direction

Implementation inventory updated 2026-11-26. This describes the checked-out
source, not the version installed on any particular host. The readiness decision
below remains the owner's recorded 2026-09-23 decision.

Binding intent is RFC 0002 — Autonomous canon (`rfcs/0002-autonomous-canon.md`).
It is BINDING. It amends `docs/architecture.md` invariants 3, 5, 9, RFC 0000,
`AGENTS.md`, `docs/product-context.md`, and the README.

Read [README.md](../README.md) for what this revision actually runs, then
[cli.md](cli.md), then [architecture.md](architecture.md), then this file.

## Readiness

The owner's 2026-09-23 steer, recorded in [D23](decision-log.md), makes
1.0.0 a public release today. The launch bar is the world model as built on
the 2026-09-21 launch stack and Telegram native sign-in. Stranger proof,
live-account qualification, independent-review receipts, seven- and
fourteen-day observation, and go/no-go or release-acceptance reports are no
longer release prerequisites. D23 supersedes the
[D19](decision-log.md#owner-amendment-to-readiness-2026-09-05) and
[D21](decision-log.md) readiness text where they conflict.

The release gates are a clean `bunx tsc --noEmit`, a green `bun test`,
`bun run build:release` with the project app credentials compiled in,
`bun run smoke:release`, and a hands-on run of the world model and Telegram
from the built package. The #497 packets that 1.0.0 does not ship stay on the
roadmap and are not claimed. Operational cutover of existing services still
requires separate authorization.

## What the product is

Local-first memory substrate. Not a harness. Hosts no agents. Canon is
Markdown on the owner disk. A loop writes canon autonomously. Every write
has provenance, confidence, sensitivity, a writer stamp, and before/after
hashes. Every write is reversible from its receipt.

There is no owner review queue, and there never will be one. The TUI
survives as audit and undo only. Conversational correction (`kizuki tell` /
MCP `correct`) is the update path a person actually uses.

## What this revision implements

Version 1.0.2.

World model: when a configured model and a source grant that permits
extraction are present, the sync rail runs typed extraction
(`kizuki.producer-response/v2`) and admits source-anchored claims about
Concepts and Situations. `kizuki world` discovers them
(`find_concepts`, `find_situations`) and reads one card (`concept`,
`situation`) with evidence, confidence, uncertainty and coverage. The same
Core projection is served as the MCP `world_view` tool, loopback HTTP
`/v1/world_view`, and the World views in `kizuki app`. `kizuki tell
--world-claim` and MCP `correct` correct a world claim; the correction is
receipted and reversible, and a second authorized client sees it on its next
read. Without a model there are no Concepts or Situations; an empty
discovery says so and points at `kizuki doctor`. Discovery and cards report
`partial` coverage while a readable source is still importing, failed its last
run, or has unconsumed extraction backlog; label search is case-insensitive
and paginated by cursor.

The same world reader also implements current evidence expansion, recorded-time
history, shared and resumed views, World Diff, task-bounded World Slice, Questions
and frontier, People, Skills, Frameworks, Procedures, exact captured ArtifactVersions,
Outcomes, Attention, Forecasts and Atlas. Core, CLI, MCP, HTTP and App use that
reader and the same authorization rules. Registered operations and their precise
coverage are documented in [the CLI reference](cli.md) and the [world verification
matrix](world/verification.md).

Implementation and extraction activation are separate. Concept and Situation
extraction is offered by default; Question, Person, Skill, Framework, Procedure,
Commitment and Decision extraction remains disabled pending real model
qualification. Their isolated synthetic integration tests do not enable them in
an owner's vault. Artifact versions come from supported connector metadata;
Outcome reports use the existing proposal seam. These inputs retain their own
provenance and authority requirements.

Consolidation is a budgeted background job over current supported claims.
Correction or revoked support withholds obsolete summaries immediately. Forecasts
use a frozen, explicitly uncalibrated heuristic and independent outcome evidence;
their scores are not a prediction-accuracy claim. Attention dispositions do not
alter truth or confidence. The [golden journey](world/golden-journey.md) documents
the tested cross-client lifecycle and its scripted-model limitations.

End-state proof and benchmark tooling: `scripts/bench/scale-targets.ts` evaluates
`kizuki.benchmark/v1` reports against the recorded S and M baselines (or another
full report) for 10x speedup targets and non-regression bounds
(`kizuki.benchmark-scale-10x/v1`). `scripts/bench/soak.ts` validates 24-hour
continuous daemon soak observations (`kizuki.soak-report/v1`, 86,400,000 ms wall
and monotonic continuity, zero unexpected restarts, bounded RSS growth, bounded
CPU, and rail health) and includes a bounded live smoke probe that never grants
24h certification. `scripts/bench/endstate-proof.ts` aggregates the `#1065`
golden journey suite digests and runs, 10x scale comparison, and 24h soak status
into `kizuki.endstate-proof/v1`; diagnostic helpers are exposed from
`scripts/go-no-go.ts` and `scripts/capability-proof.ts` with
`release_credit: false` so offline acceptance gates remain unchanged. Full 10x
speedup attainment and live 24h continuous host soak require dedicated full runs
outside unit smoke checks.

A default session context packet starts with `owner`, `now`, `commitments`
and `uncertain` sections read from authorized claims and Situations, each empty
with an explicit reason when the data does not exist. `kizuki hook
session-start` delivers that packet to Claude Code, Codex or any command-running
harness at session start and prints nothing on any failure; see
[integrations](integrations.md).

Living engram memory (`@kizuki/memt`): `kizuki memt` (`status`, `recall`,
`engram` with `experience` alias, `questions`, `answer`, `dream`, `brief`,
`sync`, `snapshot`, `deploy-check`) and four MemT MCP tools (`memt_status`,
`memt_recall`, `memt_experience`, `memt_snapshot`, alongside the four ontology
tools bringing the stdio MCP adapter to 18 tools total) store, reinforce, link,
consolidate, and retrieve engrams with a per-scope lived clock, two-timescale
traces, interference demotion, spreading activation, pull-based lessons and fact
checks, and read-only session continuity briefings under caller sensitivity
ceilings and fail-closed purge-custody rules. Without a configured MemT-1.0
SGLang GPU server, MemT operates automatically in `local-hybrid` mode;
`kizuki memt status`, `kizuki memt brief`, `kizuki memt recall`, and
`kizuki doctor` stay strictly read-only on an untouched vault.

Optional local semantic retrieval: lexical FTS works with no model or extra
service. `deploy/local-embed` provides a loopback-only local CPU embedding
server (`BAAI/bge-small-en-v1.5`, 384 dims, OpenAI and Ollama wire contracts)
for opt-in `kizuki.embedding.local-http` + `kizuki.retrieval.embedded-pg`
hybrid ranking; semantic retrieval remains off by default and live model
quality qualification remains unrun.

The public CLI including `app`, a Linux x64 baseline local native package, file ingest, FTS
query, doctor, tell/undo/audit, serve loopback, context packets, and MCP stdio
adapter. Capture never writes canon. Local files and exports are enrollable;
an opt-in Beeper Desktop connection reads local history through an approved
token reference. IMAP supports local sign-in and re-enrollment that preserves
the existing mailbox identity and checkpoint. Telegram supports native CLI
sign-in with the project app credentials compiled into the release package and
preserves its account identity and checkpoint. Connect, the first state probe,
`getMe` and sign-out each have a 45-second deadline, and an unreachable network
fails in seconds instead of hanging. Native Gmail and Google Calendar
browser sign-in use operator-configured desktop clients and separate source consent;
Calendar requires one canonical calendar and explicit fields. Their account and artifact
qualification remain separate. When no browser opens, or with `--no-browser`,
Gmail, Google Calendar and X sign-in print the authorization address and an
`ssh -L` loopback hint and keep waiting; headless sign-in has no real-account
qualification yet. ICS enrolls as a local file path or as an https feed through
`connect ics --url`. Other sign-in
connectors are not enrollable through this CLI except X own-post API native sign-in.
X requires a public native app, an exact registered fixed loopback callback, explicit
fields and history start, usage credits and separate source consent; real-account
qualification remains unrun. Its v2 protected state saves the public native app
configuration for background use. Unknown refresh outcomes survive restart and
require `connect recover-x-api --source KEY` with the existing fields and history
start to obtain a new browser grant; capture consent remains unchanged. WHOOP
remains an unregistered component. After
`import`, claims are live and `tell --claim` can name them. Canon writing
still requires a configured model; without one the sync rail leaves live
claims unwritten and doctor says so. Optional TypeSafe Jev admission sits
behind `[ports.systemone]` and never replaces that model. The automated
`scripts/stranger-proof.ts` artifact isolation check is a
deterministic release prerequisite, not a human stranger proof.

## What is stale

Owner-only promote, `kizuki review` as the 1.0 daily surface, and
"nothing writes canon except an owner-invoked promote".
`docs/wave1/specs/llm-producer.md`, `docs/wave1/specs/serve-daemon.md`,
`docs/wave1/specs/stranger-proof.md`, and
`docs/wave1/specs/security-docs.md` are VOID as written.

## Known limits

The release package is a Linux x64 baseline build. It is not signed, and
nothing is published to npm or another package registry. macOS and other
platforms run from a source checkout. Telegram, Gmail, Google Calendar, IMAP,
X and Beeper have no recorded live-account qualification on this revision;
the Beeper connector has synthetic coverage only. Additional extraction kinds
remain gated as described above. [Adaptive domain learning and collaboration
model requirements](v2-adaptive-collaboration.md) are a separate v2 checklist;
the presence of Slice, artifacts and outcomes does not establish their completion.
Exact-head repository and native package checks, migrations and installed
consumer checks are required before describing this source as a deployed release.
A vault copied at file level while a canon write is pending refuses
recovery with `receipt_stream_changed` instead of completing it; take
`kizuki backup` of a running vault instead of copying its files.

## What still holds

Frozen ingress `kizuki.event/v1`. Zero phone-home. Fail closed. No fake
surface. MIT. TypeScript on Bun. Release readiness follows D23 above.

## Decision log

See `docs/decision-log.md`. D1-D8 Gate 0 (2026-09-01). D9-D16 autonomy
(2026-09-02). RFC 0002 is the implementation brief for D9-D16. D21
(2026-09-17) makes the world model the 1.0 launch product. D23 (2026-09-23)
releases 1.0.0 with the world model and Telegram as the launch bar.
